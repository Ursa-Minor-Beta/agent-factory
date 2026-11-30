/**
 * WorkflowExecutor - runs an agent's node graph. One implementation for
 * - top-level runs: inside the run's worker process (executor-worker.ts) with progress callbacks
 *   and a cooperative stop; the hard stop is RunManager killing the worker process
 * - sub-agent runs (agent node, LLM agent tool): in-process in the same worker, with their own
 *   child run record linked to the parent
 * Runs can pause on human nodes: the run is checkpointed (status 'waiting') and resumed later from
 * the checkpoint. A paused sub-agent run pauses its caller node, so the pause reaches the top-level run.
 */
import type { Agent } from '../domain/entities/Agent.js';
import type { Run, NodeState, NodeErrorDetails, RunTrigger, HumanInputRequest } from '../domain/entities/Run.js';
import { isFinishedRunStatus } from '../domain/entities/Run.js';
import type { IRunRepository } from '../domain/interfaces/repositories/IRunRepository.js';
import type { IFileRepository } from '../domain/interfaces/repositories/IFileRepository.js';
import { ExecutionContext } from './context.js';
import { topologicalSort, validateWorkflow, extractRequiredOutputPaths, extractTemplateDependencies, extractBranchTargets } from './graph.js';
import { runNodesConcurrently, NODE_SUSPENDED } from './scheduler.js';
import { getNode, type ExecutionOptions } from './nodes/index.js';
import type { LLMProvider, TokenUsage } from './nodes/llm/types.js';
import { NodeExecutionError } from '../utils/errors.js';
import { stripBase64ForStorage } from '../utils/file-extractor.js';
import { substituteVariables } from './nodes/interpolate.js';
import { resolveWorkspaceId } from './workspace-scope.js';
import { MinimalRunRepository, runRepoForAgent } from './minimal-run-repository.js';
import { resolveNodeRef } from '../utils/node-ref.js';
import { RunSuspended, type RunCheckpoint } from './suspend.js';

/**
 * Safely clone an object, replacing circular references with '[Circular]'
 * and functions with '[Function]'. Preserves Date objects.
 * This is needed before saving to MongoDB which doesn't handle circular refs
 */
function safeClone<T>(obj: T, seen = new WeakSet<object>()): T {
  if (obj === null || typeof obj !== 'object') {
    // Handle functions
    if (typeof obj === 'function') {
      return '[Function]' as unknown as T;
    }
    return obj;
  }

  // Preserve Date objects
  if (obj instanceof Date) {
    return new Date(obj.getTime()) as unknown as T;
  }

  if (seen.has(obj as object)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(obj as object);

  if (Array.isArray(obj)) {
    return obj.map((item) => safeClone(item, seen)) as unknown as T;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    result[key] = safeClone(value, seen);
  }
  return result as T;
}

/** Progress of a top-level run (sent over IPC); sub-agent runs report via onSubAgentNodeEvent */
export interface ExecutorCallbacks {
  onNodeStarted: (nodeId: string, nodeType: string) => void;
  onNodeCompleted: (nodeId: string, nodeType: string, state: Partial<NodeState>) => void;
  onNodeFailed: (nodeId: string, nodeType: string, error: string) => void;
  onNodeSkipped: (nodeId: string, nodeType: string) => void;
}

export interface WorkflowRunOptions extends Omit<ExecutionOptions, 'workflowInput' | 'resumeState' | 'requiredOutputPaths'> {
  // Sub-agent runs: link to the parent run
  parentRunId?: string;
  triggeredBy?: RunTrigger;
  // Top-level runs
  callbacks?: ExecutorCallbacks;
  /** Max workflow nodes executed in parallel */
  maxParallelNodes?: number;
}

export interface WorkflowResult {
  status: 'completed' | 'failed' | 'cancelled' | 'waiting';
  /** nodeRefs into the output node state - resolved values with minimal run logging (nothing stored) */
  output: Record<string, unknown>;
  files?: string[];
  error?: string;
  /** Human nodes the run is paused on (status 'waiting'), including those of nested sub-agent runs */
  waitingFor?: HumanInputRequest[];
}

const CANCELLED_RESULT: WorkflowResult = { output: {}, status: 'cancelled' };

/**
 * Options for a sub-agent run started by a node of the current run (agent node / agent tool).
 * Client tools, per-node state and the caller's run identity are not passed down.
 */
export function subAgentOptions(
  options: ExecutionOptions,
  extra: { callStack: Set<string>; subAgentPath: string[]; triggeredBy: RunTrigger }
): WorkflowRunOptions {
  return {
    providers: options.providers,
    agentRepo: options.agentRepo,
    runRepo: options.runRepo,
    messageRepo: options.messageRepo,
    memorySchemaRepo: options.memorySchemaRepo,
    memoryStoreRepo: options.memoryStoreRepo,
    scheduleService: options.scheduleService,
    webhookService: options.webhookService,
    fileRepo: options.fileRepo,
    userId: options.userId,
    resolvedSecrets: options.resolvedSecrets,
    resolvedVariables: options.resolvedVariables,
    scopeWorkspaceId: options.scopeWorkspaceId,
    resolveScope: options.resolveScope,
    sessionId: options.sessionId,
    messages: options.messages,
    sessionNotes: options.sessionNotes,
    onSessionNotesUpdate: options.onSessionNotesUpdate,
    maxNotesLength: options.maxNotesLength,
    onSubAgentNodeEvent: options.onSubAgentNodeEvent,
    onToolCallEvent: options.onToolCallEvent,
    humanResponses: options.humanResponses,
    shouldStop: options.shouldStop,
    parentRunId: options.currentRunId,
    ...extra,
  };
}

export class WorkflowExecutor {
  constructor(
    private runRepo: IRunRepository,
    private fileRepo?: IFileRepository
  ) {}

  /**
   * Top-level run: execute the workflow for an existing run record (status 'running')
   */
  async run(
    runId: string,
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    options: WorkflowRunOptions
  ): Promise<WorkflowResult> {
    const runRepo = runRepoForAgent(agent, this.runRepo);

    const validation = validateWorkflow(agent.nodes);
    if (!validation.valid) {
      const error = `Invalid workflow: ${validation.errors.join(', ')}`;
      if (!await runRepo.fail(runId, error)) return CANCELLED_RESULT;
      return { output: {}, status: 'failed', error };
    }

    if (!await this.isStillRunning(runRepo, runId)) {
      return CANCELLED_RESULT;
    }

    // Initialize node states
    for (const node of agent.nodes) {
      await runRepo.updateNodeState(runId, node.id, {
        nodeType: node.type,
        status: 'pending',
        input: null,
        output: null,
        error: null,
        startedAt: null,
        completedAt: null,
      });
    }

    return this.executeWorkflow(agent, input, userId, runId, options);
  }

  /**
   * Top-level run: continue a paused run from its checkpoint (run already claimed as 'running')
   */
  async resume(runId: string, checkpoint: RunCheckpoint, options: WorkflowRunOptions): Promise<WorkflowResult> {
    if (!await this.isStillRunning(runRepoForAgent(checkpoint.agent, this.runRepo), runId)) {
      return CANCELLED_RESULT;
    }
    return this.executeWorkflow(checkpoint.agent, checkpoint.input, checkpoint.userId, runId, options, checkpoint);
  }

  /**
   * Sub-agent run (agent node / agent tool): creates a child run record linked to the parent.
   * Returns the run - status 'waiting' (with waitingFor) if it paused on human nodes.
   */
  async executeInternal(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    options: WorkflowRunOptions
  ): Promise<Run> {
    const validation = validateWorkflow(agent.nodes);
    if (!validation.valid) {
      throw new Error(`Invalid workflow: ${validation.errors.join(', ')}`);
    }

    const runRepo = runRepoForAgent(agent, this.runRepo);
    const run = await runRepo.create({
      agentId: agent.id,
      userId,
      input,
      parentRunId: options.parentRunId,
      triggeredBy: options.triggeredBy,
    });
    await runRepo.updateStatus(run.id, 'running');

    return this.finishInternal(runRepo, run.id, options, () => this.executeWorkflow(agent, input, userId, run.id, options));
  }

  /**
   * Continue a paused sub-agent run from its checkpoint. If it is not waiting anymore
   * (e.g. cancelled), it is returned as is.
   */
  async resumeInternal(runId: string, options: WorkflowRunOptions): Promise<Run> {
    const serialized = await this.runRepo.getCheckpoint(runId);
    if (!serialized) {
      return (await this.runRepo.findById(runId))!;
    }
    const checkpoint = JSON.parse(serialized) as RunCheckpoint;
    const runRepo = runRepoForAgent(checkpoint.agent, this.runRepo);

    // Compare-and-set waiting -> running: a concurrent cancel wins or loses as a whole
    if (!await runRepo.updateStatus(runId, 'running')) {
      return (await runRepo.findById(runId))!;
    }

    return this.finishInternal(runRepo, runId, options, () =>
      this.executeWorkflow(checkpoint.agent, checkpoint.input, checkpoint.userId, runId, options, checkpoint)
    );
  }

  /**
   * Run a sub-agent workflow and return its run as stored (plus in-memory output with minimal logging).
   * Usage and child ids roll up into the parent once the run finishes - not when it pauses.
   */
  private async finishInternal(
    runRepo: IRunRepository,
    runId: string,
    options: WorkflowRunOptions,
    execute: () => Promise<WorkflowResult>
  ): Promise<Run> {
    let result: WorkflowResult;
    try {
      result = await execute();
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await runRepo.fail(runId, message);
      result = { output: {}, status: 'failed', error: message };
    }

    let run = (await runRepo.findById(runId))!;
    // Minimal run logging stores no output/files - return them from memory to the caller
    if (runRepo instanceof MinimalRunRepository && run.status === 'completed') {
      run = { ...run, output: result.output, files: result.files };
    }

    if (options.parentRunId && isFinishedRunStatus(run.status)) {
      await runRepo.rollUpChildRun(options.parentRunId, [run.id, ...(run.childRunIds ?? [])], run.usage);
    }
    return run;
  }

  /**
   * The run may have been cancelled between being marked 'running' and execution starting
   * (e.g. cancel right after a human answer claimed it) - then no node must run
   */
  private async isStillRunning(runRepo: IRunRepository, runId: string): Promise<boolean> {
    const run = await runRepo.findById(runId);
    return run?.status === 'running';
  }

  /**
   * Core workflow execution: runs the nodes (from scratch or from a checkpoint) and writes the
   * final run status. Final status writes are compare-and-set - when rejected (run cancelled
   * meanwhile) the result is 'cancelled'.
   */
  private async executeWorkflow(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    runId: string,
    options: WorkflowRunOptions,
    checkpoint?: RunCheckpoint
  ): Promise<WorkflowResult> {
    const runRepo = runRepoForAgent(agent, this.runRepo);
    const context = checkpoint ? ExecutionContext.fromSnapshot(checkpoint.context) : new ExecutionContext();
    const executionOrder = topologicalSort(agent.nodes);
    // Tracked in memory - run records may not store node outputs/files (minimal run logging)
    const outputNodeStates: Record<string, NodeState> = { ...checkpoint?.outputNodeStates };
    const allFiles: string[] = [...(checkpoint?.files ?? [])];
    // For the checkpoint if the run pauses: completed/skipped nodes, requests and state of waiting nodes
    const finishedNodeIds = new Set<string>(checkpoint?.finishedNodeIds);
    const waitingFor: HumanInputRequest[] = [];
    const suspendedNodes: Record<string, unknown> = {};
    const shouldStop = () => options.shouldStop?.() ?? false;

    // Each agent runs with its own workspace secrets/variables (or global), not the caller's
    let resolvedSecrets = options.resolvedSecrets;
    let resolvedVariables = options.resolvedVariables;
    const effectiveUserId = options.userId ?? userId;
    if (options.resolveScope && agent.workspaceId !== options.scopeWorkspaceId) {
      const scope = await options.resolveScope(effectiveUserId, agent.workspaceId);
      resolvedSecrets = scope.secrets;
      resolvedVariables = scope.variables;
    }

    // Latest session notes - a resumed run must not start from stale notes
    let sessionNotes = options.sessionNotes;

    const execOptions: ExecutionOptions = {
      providers: options.providers,
      workflowInput: input,
      agentRepo: options.agentRepo,
      runRepo,
      messageRepo: options.messageRepo,
      memorySchemaRepo: options.memorySchemaRepo,
      memoryStoreRepo: options.memoryStoreRepo,
      scheduleService: options.scheduleService,
      webhookService: options.webhookService,
      fileRepo: options.fileRepo ?? this.fileRepo,
      callStack: options.callStack ?? new Set([agent.id]),
      userId: effectiveUserId,
      workspaceId: await resolveWorkspaceId(agent, input, effectiveUserId, options.agentRepo), // For workspace-scoped resources
      currentRunId: runId, // For parent-child run linking
      sessionId: options.sessionId,
      messages: options.messages,
      sessionNotes,
      onSessionNotesUpdate: async (notes) => {
        sessionNotes = notes;
        await options.onSessionNotesUpdate?.(notes);
      },
      maxNotesLength: options.maxNotesLength,
      resolvedSecrets,
      resolvedVariables,
      scopeWorkspaceId: agent.workspaceId, // secrets/variables above are for agent.workspaceId
      resolveScope: options.resolveScope,
      onSubAgentNodeEvent: options.onSubAgentNodeEvent,
      subAgentPath: options.subAgentPath,
      onToolCallEvent: options.onToolCallEvent,
      clientTools: options.clientTools,
      requestClientTool: options.requestClientTool,
      humanResponses: options.humanResponses,
      shouldStop: options.shouldStop,
    };

    // Top-level runs report via callbacks, sub-agent runs as sub-agent node events
    const emitNodeEvent = (
      nodeId: string,
      nodeType: string,
      status: 'started' | 'completed' | 'failed' | 'skipped',
      details: { state?: Partial<NodeState>; error?: string } = {}
    ) => {
      const { callbacks } = options;
      if (callbacks) {
        if (status === 'started') callbacks.onNodeStarted(nodeId, nodeType);
        else if (status === 'completed') callbacks.onNodeCompleted(nodeId, nodeType, details.state ?? {});
        else if (status === 'failed') callbacks.onNodeFailed(nodeId, nodeType, details.error ?? '');
        else callbacks.onNodeSkipped(nodeId, nodeType);
        return;
      }
      options.onSubAgentNodeEvent?.({
        runId,
        parentRunId: options.parentRunId,
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        nodeType,
        path: [...(options.subAgentPath ?? []), nodeId],
        status,
        error: details.error,
      });
    };

    // Returns error message if the node failed, NODE_SUSPENDED if it waits for a human, null otherwise
    const runNode = async (nodeId: string): Promise<string | null | typeof NODE_SUSPENDED> => {
      const rawNode = agent.nodes.find((n) => n.id === nodeId);
      if (!rawNode) return null;

      // Substitute {{var:KEY}} user variables in node inputs
      const node = resolvedVariables
        ? { ...rawNode, data: substituteVariables(rawNode.data, resolvedVariables) }
        : rawNode;

      if (node.type !== 'output') {
        // Check if this node should be skipped (disabled, inactive branch or all dependencies skipped)
        const skipReason = context.getSkipReason(nodeId, extractTemplateDependencies(node), node.disabled === true);
        if (skipReason) {
          // A skipped branch node activates none of its branches, so its targets are skipped too
          if (node.type === 'branch') {
            context.setBranchControl(nodeId, {
              branchNodeId: nodeId,
              activeBranch: '',
              activeNodes: [],
              allBranchNodes: [...extractBranchTargets(node)],
            });
          }
          await runRepo.updateNodeState(runId, nodeId, {
            nodeType: node.type,
            status: 'skipped',
            input: safeClone(node.data),
            output: { __skipped: true, reason: skipReason },
            error: null,
            startedAt: new Date(),
            completedAt: new Date(),
          });
          finishedNodeIds.add(nodeId);
          emitNodeEvent(nodeId, node.type, 'skipped');
          return null;
        }
      }

      // Update node state to running with input data
      const llmProvider = node.type === 'llm'
        ? (node.data as { provider?: LLMProvider }).provider
        : undefined;
      const providerEntry = llmProvider ? options.providers[llmProvider] : undefined;
      await runRepo.updateNodeState(runId, nodeId, {
        nodeType: node.type,
        status: 'running',
        input: safeClone(node.data),
        ...(providerEntry?.configId && {
          providerConfig: { id: providerEntry.configId, name: providerEntry.name ?? '' },
        }),
        startedAt: new Date(),
      });
      emitNodeEvent(nodeId, node.type, 'started');

      const nodeHandler = getNode(node.type);

      // Compute which output paths downstream nodes need (for SSE early termination)
      const requiredOutputPaths = extractRequiredOutputPaths(agent.nodes, nodeId);
      const nodeExecOptions: ExecutionOptions = {
        ...execOptions,
        ...(requiredOutputPaths.length > 0 && { requiredOutputPaths }),
        // State this node saved when the run paused on it
        resumeState: checkpoint?.suspendedNodes?.[nodeId],
      };

      try {
        const result = await nodeHandler.execute(node, context, nodeExecOptions);

        // Cancelled during execution - scheduler reports the run as cancelled
        if (shouldStop()) {
          return null;
        }

        // Node outputs contain temp refs ({{temp:nodeId:idx}}) instead of base64
        // Base64 data is stored separately in ExecutionContext.tempFiles
        // Output node resolves temp refs and saves files to DB with permanent {{inner:id}} refs

        // Strip any remaining base64 for MongoDB storage (as safety measure)
        const outputForStorage = result.outputs && typeof result.outputs === 'object'
          ? stripBase64ForStorage(result.outputs as Record<string, unknown>)
          : result.outputs;

        // Use safeClone to handle circular references before saving to MongoDB
        const nodeState: Partial<NodeState> = {
          status: 'completed',
          output: safeClone(outputForStorage),
          state: safeClone(result.state),
          files: result.files,
          completedAt: new Date(),
        };
        await runRepo.updateNodeState(runId, nodeId, nodeState);
        if (result.files) {
          allFiles.push(...result.files);
        }
        if (node.type === 'output') {
          outputNodeStates[nodeId] = { input: null, error: null, startedAt: null, ...nodeState } as NodeState;
        }

        // Accumulate LLM usage at run level
        if (node.type === 'llm' && result.outputs) {
          const outputs = result.outputs as { usage?: TokenUsage };
          const nodeData = node.data as { provider?: LLMProvider };
          if (outputs.usage && nodeData.provider) {
            await runRepo.addUsage(runId, nodeData.provider, outputs.usage);
          }
        }

        finishedNodeIds.add(nodeId);
        emitNodeEvent(nodeId, node.type, 'completed', { state: nodeState });
      }
      catch (error) {
        // Waits for a person (own human node or a paused sub-agent run) - not a failure
        if (error instanceof RunSuspended) {
          waitingFor.push(...error.requests);
          suspendedNodes[nodeId] = error.resumeState;
          await runRepo.updateNodeState(runId, nodeId, {
            status: 'waiting',
            output: { waitingFor: error.requests },
          });
          return NODE_SUSPENDED;
        }

        const errorMessage = error instanceof Error ? error.message : String(error);

        // Build error details for debugging
        let errorDetails: NodeErrorDetails | undefined;
        if (error instanceof NodeExecutionError) {
          errorDetails = {
            message: error.message,
            stack: error.stack,
            request: error.context.request,
            response: error.context.response,
            cause: error.originalError?.message,
            toolCalls: error.context.toolCalls?.length ? error.context.toolCalls : undefined,
          };
        }
        else if (error instanceof Error) {
          errorDetails = {
            message: error.message,
            stack: error.stack,
          };
        }

        // Update node state to failed (include state if available from error)
        const errorState = error instanceof NodeExecutionError ? safeClone(error.state) : undefined;
        await runRepo.updateNodeState(runId, nodeId, {
          status: 'failed',
          error: errorMessage,
          errorDetails,
          state: errorState,
          completedAt: new Date(),
        });
        emitNodeEvent(nodeId, node.type, 'failed', { error: errorMessage });

        return errorMessage;
      }
      return null;
    };

    try {
      const scheduled = await runNodesConcurrently(agent.nodes, executionOrder, runNode, {
        shouldStop,
        maxParallel: options.maxParallelNodes,
        finished: finishedNodeIds,
      });

      if (scheduled.status === 'cancelled') {
        await runRepo.updateStatus(runId, 'cancelled');
        return CANCELLED_RESULT;
      }
      if (scheduled.status === 'failed') {
        if (!await runRepo.fail(runId, scheduled.error)) return CANCELLED_RESULT;
        return { output: {}, status: 'failed', error: scheduled.error };
      }
      if (scheduled.status === 'suspended') {
        const nextCheckpoint: RunCheckpoint = {
          version: 1,
          agent,
          input,
          userId,
          context: context.toSnapshot(),
          finishedNodeIds: [...finishedNodeIds],
          suspendedNodes,
          outputNodeStates,
          files: allFiles,
          sessionContext: options.sessionId
            ? { sessionId: options.sessionId, messages: options.messages, notes: sessionNotes, maxNotesLength: options.maxNotesLength }
            : undefined,
          maxParallelNodes: options.maxParallelNodes,
        };
        if (!await runRepo.suspend(runId, waitingFor, JSON.stringify(safeClone(nextCheckpoint)))) {
          return CANCELLED_RESULT;
        }
        return { output: {}, status: 'waiting', waitingFor };
      }

      // Get output from output nodes - store references instead of duplicating data
      const outputNodes = agent.nodes.filter((n) => n.type === 'output');
      const output: Record<string, unknown> = {};
      const resolvedOutput: Record<string, unknown> = {};

      for (const outputNode of outputNodes) {
        const data = outputNode.data ?? {};
        // Each field in the output node's data becomes an output field
        for (const key of Object.keys(data)) {
          output[key] = `nodeRef:${outputNode.id}:${key}`;
          resolvedOutput[key] = resolveNodeRef(output[key] as string, outputNodeStates);
        }
      }

      const files = allFiles.length > 0 ? allFiles : undefined;
      if (!await runRepo.complete(runId, output, files)) {
        return CANCELLED_RESULT;
      }
      // Minimal run logging stores no output - return resolved values to the caller instead of nodeRefs
      return {
        output: runRepo instanceof MinimalRunRepository ? resolvedOutput : output,
        status: 'completed',
        files,
      };
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!await runRepo.fail(runId, errorMessage)) return CANCELLED_RESULT;
      return { output: {}, status: 'failed', error: errorMessage };
    }
  }
}
