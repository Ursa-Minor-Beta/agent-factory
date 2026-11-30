import type { Agent } from '../domain/entities/Agent.js';
import type { Run, NodeState, NodeErrorDetails, RunTrigger } from '../domain/entities/Run.js';
import type { IRunRepository } from '../domain/interfaces/repositories/IRunRepository.js';
import type { IFileRepository } from '../domain/interfaces/repositories/IFileRepository.js';
import { ExecutionContext } from './context.js';
import { topologicalSort, validateWorkflow, extractRequiredOutputPaths, extractTemplateDependencies, extractBranchTargets } from './graph.js';
import { runNodesConcurrently } from './scheduler.js';
import { getNode, type ProviderConfig, type ExecutionOptions } from './nodes/index.js';
import type { SubAgentNodeEvent } from './nodes/base.js';
import type { LLMProvider, TokenUsage } from './nodes/llm/types.js';
import { NodeExecutionError } from '../utils/errors.js';
import { stripBase64ForStorage } from '../utils/file-extractor.js';
import { substituteVariables } from './nodes/interpolate.js';
import { resolveWorkspaceId } from './workspace-scope.js';
import { MinimalRunRepository, runRepoForAgent } from './minimal-run-repository.js';
import { resolveNodeRef } from '../utils/node-ref.js';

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

export interface ExecutorOptions {
  providers: ProviderConfig;
}

export interface InternalExecutionOptions extends ExecutionOptions {
  // Parent-child tracking
  parentRunId?: string;
  triggeredBy?: RunTrigger;
  // All fields from ExecutionOptions are inherited
}

interface InternalResult {
  output: Record<string, unknown>;
  /** Output with nodeRefs resolved from in-memory node outputs */
  resolvedOutput?: Record<string, unknown>;
  status: 'completed' | 'failed';
  error?: string;
  files?: string[];
}

export class WorkflowExecutor {
  constructor(
    private runRepo: IRunRepository,
    private fileRepo?: IFileRepository
  ) {}

  /**
   * Execute a workflow and create a run record
   */
  async execute(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    options: ExecutorOptions & Partial<InternalExecutionOptions>
  ): Promise<Run> {
    // Validate workflow
    const validation = validateWorkflow(agent.nodes);
    if (!validation.valid) {
      throw new Error(`Invalid workflow: ${validation.errors.join(', ')}`);
    }

    const runRepo = runRepoForAgent(agent, this.runRepo);
    if (runRepo !== this.runRepo) {
      return new WorkflowExecutor(runRepo, this.fileRepo).execute(agent, input, userId, { ...options, runRepo });
    }

    // Create run record
    let run = await this.runRepo.create({
      agentId: agent.id,
      userId,
      input,
    });

    // Update status to running
    run = (await this.runRepo.updateStatus(run.id, 'running'))!;

    // Initialize node states
    for (const node of agent.nodes) {
      await this.runRepo.updateNodeState(run.id, node.id, {
        nodeType: node.type,
        status: 'pending',
        input: null,
        output: null,
        error: null,
        startedAt: null,
        completedAt: null,
      });
    }

    try {
      const result = await this.executeWorkflow(agent, input, userId, run.id, options);

      if (result.status === 'completed') {
        run = this.withResult(await this.finalRun(run.id, this.runRepo.complete(run.id, result.output, result.files)), result);
      }
      else {
        run = await this.finalRun(run.id, this.runRepo.fail(run.id, result.error ?? 'Unknown error'));
      }

      return run;
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      run = await this.finalRun(run.id, this.runRepo.fail(run.id, errorMessage));
      return run;
    }
  }

  /**
   * Execute a workflow internally (for sub-agent calls)
   * Creates a child run record linked to parent - used by AgentNode and tool calls
   */
  async executeInternal(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    options: InternalExecutionOptions
  ): Promise<Run> {
    // Validate workflow
    const validation = validateWorkflow(agent.nodes);
    if (!validation.valid) {
      throw new Error(`Invalid workflow: ${validation.errors.join(', ')}`);
    }

    const runRepo = runRepoForAgent(agent, this.runRepo);
    if (runRepo !== this.runRepo) {
      return new WorkflowExecutor(runRepo, this.fileRepo).executeInternal(agent, input, userId, { ...options, runRepo });
    }

    // Create a child run record linked to parent
    let run = await this.runRepo.create({
      agentId: agent.id,
      userId,
      input,
      parentRunId: options.parentRunId,
      triggeredBy: options.triggeredBy,
    });

    run = (await this.runRepo.updateStatus(run.id, 'running'))!;

    try {
      const result = await this.executeWorkflow(agent, input, userId, run.id, options);

      if (result.status === 'completed') {
        run = this.withResult(await this.finalRun(run.id, this.runRepo.complete(run.id, result.output, result.files)), result);
      }
      else {
        run = await this.finalRun(run.id, this.runRepo.fail(run.id, result.error ?? 'Unknown error'));
      }
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      run = await this.finalRun(run.id, this.runRepo.fail(run.id, errorMessage));
    }

    // Roll this run (with its descendants and their usage) up into the parent
    if (options.parentRunId) {
      await this.runRepo.rollUpChildRun(options.parentRunId, [run.id, ...(run.childRunIds ?? [])], run.usage);
    }

    return run;
  }

  /**
   * Final status writes are compare-and-set: when rejected (e.g. the parent run cancelled this
   * child meanwhile) the run keeps its current status - return it as stored
   */
  private async finalRun(runId: string, write: Promise<Run | null>): Promise<Run> {
    return (await write) ?? (await this.runRepo.findById(runId))!;
  }

  /**
   * Minimal run logging stores no output/files - return them from memory to the caller
   */
  private withResult(run: Run, result: InternalResult): Run {
    if (!(this.runRepo instanceof MinimalRunRepository)) {
      return run;
    }
    return { ...run, output: result.resolvedOutput ?? {}, files: result.files };
  }

  /**
   * Core workflow execution logic
   */
  private async executeWorkflow(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    runId: string,
    options: ExecutorOptions & Partial<InternalExecutionOptions>
  ): Promise<InternalResult> {
    const context = new ExecutionContext();
    const executionOrder = topologicalSort(agent.nodes);
    // Tracked in memory - run records may not store node outputs/files (minimal run logging)
    const outputNodeStates: Record<string, NodeState> = {};
    const allFiles: string[] = [];

    // Each agent runs with its own workspace secrets/variables (or global), not the caller's
    let resolvedSecrets = options.resolvedSecrets;
    let resolvedVariables = options.resolvedVariables;
    if (options.resolveScope && agent.workspaceId !== options.scopeWorkspaceId) {
      const scope = await options.resolveScope(options.userId ?? userId, agent.workspaceId);
      resolvedSecrets = scope.secrets;
      resolvedVariables = scope.variables;
    }

    // Build full execution options
    const execOptions: ExecutionOptions = {
      providers: options.providers,
      workflowInput: input,
      agentRepo: options.agentRepo,
      runRepo: options.runRepo ?? this.runRepo,
      messageRepo: options.messageRepo,
      memorySchemaRepo: options.memorySchemaRepo,
      memoryStoreRepo: options.memoryStoreRepo,
      scheduleService: options.scheduleService,
      webhookService: options.webhookService,
      fileRepo: options.fileRepo ?? this.fileRepo,
      callStack: options.callStack,
      userId: options.userId ?? userId,
      workspaceId: await resolveWorkspaceId(agent, input, options.userId ?? userId, options.agentRepo), // For workspace-scoped resources
      currentRunId: runId,
      sessionId: options.sessionId,
      messages: options.messages,
      sessionNotes: options.sessionNotes,
      onSessionNotesUpdate: options.onSessionNotesUpdate,
      maxNotesLength: options.maxNotesLength,
      resolvedSecrets,
      resolvedVariables,
      scopeWorkspaceId: agent.workspaceId,
      resolveScope: options.resolveScope,
      onSubAgentNodeEvent: options.onSubAgentNodeEvent,
      subAgentPath: options.subAgentPath,
      onToolCallEvent: options.onToolCallEvent,
    };

    const emitNodeEvent = (nodeId: string, nodeType: string, status: SubAgentNodeEvent['status'], error?: string) => {
      options.onSubAgentNodeEvent?.({
        runId,
        parentRunId: options.parentRunId,
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        nodeType,
        path: [...(options.subAgentPath ?? []), nodeId],
        status,
        error,
      });
    };

    // Returns error message if the node failed, null otherwise
    const runNode = async (nodeId: string): Promise<string | null> => {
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
          await this.runRepo.updateNodeState(runId, nodeId, {
            nodeType: node.type,
            status: 'skipped',
            input: safeClone(node.data),
            output: {
              __skipped: true,
              reason: skipReason
            },
            error: null,
            startedAt: new Date(),
            completedAt: new Date(),
          });
          emitNodeEvent(nodeId, node.type, 'skipped');
          return null;
        }
      }

      // Update node state to running with input data
      await this.runRepo.updateNodeState(runId, nodeId, {
        nodeType: node.type,
        status: 'running',
        input: safeClone(node.data),
        startedAt: new Date(),
      });
      emitNodeEvent(nodeId, node.type, 'started');

      const nodeHandler = getNode(node.type);

      // Compute which output paths downstream nodes need (for SSE early termination)
      const requiredOutputPaths = extractRequiredOutputPaths(agent.nodes, nodeId);
      const nodeExecOptions = requiredOutputPaths.length > 0
        ? { ...execOptions, requiredOutputPaths, fileRepo: this.fileRepo }
        : { ...execOptions, fileRepo: this.fileRepo };

      try {
        const result = await nodeHandler.execute(node, context, nodeExecOptions);

        // Node outputs contain temp refs ({{temp:nodeId:idx}}) instead of base64
        // Base64 data is stored separately in ExecutionContext.tempFiles
        // Downstream nodes can resolve temp refs via resolveTempRefsToBase64() if needed
        // Output node resolves temp refs and saves files to DB with permanent {{inner:id}} refs

        // Strip any remaining base64 for MongoDB storage (as safety measure)
        const outputForStorage = result.outputs && typeof result.outputs === 'object'
          ? stripBase64ForStorage(result.outputs as Record<string, unknown>)
          : result.outputs;

        // Update node state to completed
        // Use safeClone to handle circular references before saving to MongoDB
        const output = safeClone(outputForStorage);
        await this.runRepo.updateNodeState(runId, nodeId, {
          status: 'completed',
          output,
          state: safeClone(result.state),
          files: result.files,
          completedAt: new Date(),
        });
        if (result.files) {
          allFiles.push(...result.files);
        }
        if (node.type === 'output') {
          outputNodeStates[nodeId] = { status: 'completed', input: null, output, error: null, startedAt: null, completedAt: null };
        }

        // Accumulate LLM usage at run level
        if (node.type === 'llm' && result.outputs) {
          const outputs = result.outputs as { usage?: TokenUsage };
          const nodeData = node.data as { provider?: LLMProvider };
          if (outputs.usage && nodeData.provider) {
            await this.runRepo.addUsage(runId, nodeData.provider, outputs.usage);
          }
        }

        emitNodeEvent(nodeId, node.type, 'completed');
      }
      catch (error) {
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
        const errorState =
            error instanceof NodeExecutionError ? safeClone(error.state) : undefined;
        await this.runRepo.updateNodeState(runId, nodeId, {
          status: 'failed',
          error: errorMessage,
          errorDetails,
          state: errorState,
          completedAt: new Date(),
        });
        emitNodeEvent(nodeId, node.type, 'failed', errorMessage);

        return errorMessage;
      }
      return null;
    };

    try {
      const scheduled = await runNodesConcurrently(agent.nodes, executionOrder, runNode);
      if (scheduled.status === 'failed') {
        return { output: {}, status: 'failed', error: scheduled.error };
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

      return { output, resolvedOutput, status: 'completed', files: allFiles.length > 0 ? allFiles : undefined };
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { output: {}, status: 'failed', error: errorMessage };
    }
  }
}
