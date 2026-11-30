/**
 * WorkerExecutor - Workflow executor designed for child process context.
 * Similar to WorkflowExecutor but with:
 * - Cancellation support (no new nodes start once shouldStop is true)
 * - Progress callbacks for IPC updates
 * - Works with pre-created run record
 */
import type { Agent } from '../../domain/entities/Agent.js';
import type { NodeState, NodeErrorDetails, HumanInputRequest, HumanInputResponse } from '../../domain/entities/Run.js';
import type { LLMProvider, TokenUsage } from '../nodes/llm/types.js';
import type { IRunRepository } from '../../domain/interfaces/repositories/IRunRepository.js';
import type { IFileRepository } from '../../domain/interfaces/repositories/IFileRepository.js';
import type { IAgentRepository } from '../../domain/interfaces/repositories/IAgentRepository.js';
import type { IMessageRepository } from '../../domain/interfaces/repositories/IMessageRepository.js';
import type { IMemorySchemaRepository } from '../../domain/interfaces/repositories/IMemorySchemaRepository.js';
import type { IMemoryStoreRepository } from '../../domain/interfaces/repositories/IMemoryStoreRepository.js';
import { ExecutionContext } from '../context.js';
import { topologicalSort, validateWorkflow, extractRequiredOutputPaths, extractTemplateDependencies, extractBranchTargets } from '../graph.js';
import { runNodesConcurrently, NODE_SUSPENDED } from '../scheduler.js';
import { getNode, type ProviderConfig, type ExecutionOptions } from '../nodes/index.js';
import type { SubAgentNodeEvent, ClientToolCall, ToolCallEvent, ResolvedScope } from '../nodes/base.js';
import type { ClientToolDefinition } from '../tools/types.js';
import type { RunCheckpoint, ResumeConfig } from './messages.js';
import { HumanInputRequired } from '../nodes/human.js';
import { NodeExecutionError } from '../../utils/errors.js';
import { stripBase64ForStorage } from '../../utils/file-extractor.js';
import { substituteVariables } from '../nodes/interpolate.js';
import { resolveWorkspaceId } from '../workspace-scope.js';
import { MinimalRunRepository, runRepoForAgent } from '../minimal-run-repository.js';
import { resolveNodeRef } from '../../utils/node-ref.js';

/**
 * Safely clone an object, replacing circular references with '[Circular]'
 * and functions with '[Function]'. Preserves Date objects.
 */
function safeClone<T>(obj: T, seen = new WeakSet<object>()): T {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'function') {
      return '[Function]' as unknown as T;
    }
    return obj;
  }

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

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface WorkerExecutorCallbacks {
  /** Check if execution should stop */
  shouldStop: () => boolean;
  /** Called when a node starts executing */
  onNodeStarted: (nodeId: string, nodeType: string) => void;
  /** Called when a node completes successfully */
  onNodeCompleted: (nodeId: string, nodeType: string, state: Partial<NodeState>) => void;
  /** Called when a node fails */
  onNodeFailed: (nodeId: string, nodeType: string, error: string) => void;
  /** Called when a node is skipped */
  onNodeSkipped: (nodeId: string, nodeType: string) => void;
  /** Called on node events of nested sub-agent runs */
  onSubAgentNodeEvent?: (event: SubAgentNodeEvent) => void;
  /** Called on server tool call events (top-level and nested sub-agents) */
  onToolCallEvent?: (event: ToolCallEvent) => void;
}

export interface SessionContext {
  sessionId: string;
  messages?: ChatMessage[];
  /** LLM-managed notes/scratchpad - persists important context */
  notes?: string;
  /** Callback to persist updated notes */
  onNotesUpdate?: (notes: string) => Promise<void>;
  /** Max length for session notes (default: 8000) */
  maxNotesLength?: number;
}

export interface WorkerExecutorOptions {
  providers: ProviderConfig;
  resolvedSecrets?: Record<string, string>;
  resolvedVariables?: Record<string, string>;
  /** Rebuilds secrets/variables for sub-agents in another workspace */
  resolveScope?: (userId: string, workspaceId?: string) => Promise<ResolvedScope>;
  /** Session context for chat-based execution */
  sessionContext?: SessionContext;
  /** Max workflow nodes executed in parallel */
  maxParallelNodes?: number;
  /** Tools executed by the client (UI) - top-level run only */
  clientTools?: ClientToolDefinition[];
  requestClientTool?: (call: ClientToolCall) => Promise<unknown>;
  /** Answers to human nodes by nodeId (resume only) */
  humanResponses?: Record<string, HumanInputResponse>;
}

export interface WorkerExecutionResult {
  output: Record<string, unknown>;
  status: 'completed' | 'failed' | 'cancelled' | 'waiting';
  error?: string;
  /** Human nodes the run is paused on (status 'waiting') */
  waitingFor?: HumanInputRequest[];
  /** File references created during execution (for output nodes with file data) */
  files?: string[];
}

const CANCELLED_RESULT: WorkerExecutionResult = { output: {}, status: 'cancelled' };

export class WorkerExecutor {
  private stopRequested = false;

  constructor(
    private runRepo: IRunRepository,
    private fileRepo: IFileRepository | undefined,
    private agentRepo: IAgentRepository,
    private messageRepo: IMessageRepository,
    private memorySchemaRepo: IMemorySchemaRepository | undefined,
    private memoryStoreRepo: IMemoryStoreRepository | undefined,
    private callbacks: WorkerExecutorCallbacks,
    private managementServices: Pick<ExecutionOptions, 'scheduleService' | 'webhookService'> = {}
  ) {}

  /**
   * Request the executor to stop at the next opportunity
   */
  requestStop(): void {
    this.stopRequested = true;
  }

  /**
   * Check if stop has been requested
   */
  private shouldStop(): boolean {
    return this.stopRequested || this.callbacks.shouldStop();
  }

  /**
   * Execute a workflow for an existing run record
   */
  async execute(
    runId: string,
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    options: WorkerExecutorOptions
  ): Promise<WorkerExecutionResult> {
    // Validate workflow
    const validation = validateWorkflow(agent.nodes);
    if (!validation.valid) {
      return {
        output: {},
        status: 'failed',
        error: `Invalid workflow: ${validation.errors.join(', ')}`,
      };
    }

    this.runRepo = runRepoForAgent(agent, this.runRepo);
    if (!await this.isStillRunning(runId)) {
      return CANCELLED_RESULT;
    }

    // Initialize node states
    for (const node of agent.nodes) {
      await this.runRepo.updateNodeState(runId, node.id, {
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
   * Continue a run paused on human nodes from its checkpoint (run already claimed as 'running')
   */
  async resume(runId: string, resume: ResumeConfig, options: WorkerExecutorOptions): Promise<WorkerExecutionResult> {
    const { checkpoint } = resume;
    this.runRepo = runRepoForAgent(checkpoint.agent, this.runRepo);
    if (!await this.isStillRunning(runId)) {
      return CANCELLED_RESULT;
    }
    return this.executeWorkflow(
      checkpoint.agent,
      checkpoint.input,
      checkpoint.userId,
      runId,
      { ...options, humanResponses: resume.humanResponses },
      checkpoint
    );
  }

  /**
   * The run may have been cancelled between being marked 'running' and this worker starting
   * (e.g. cancel right after a human answer claimed it) - then no node must run
   */
  private async isStillRunning(runId: string): Promise<boolean> {
    const run = await this.runRepo.findById(runId);
    return run?.status === 'running';
  }

  /**
   * Core workflow execution logic
   */
  private async executeWorkflow(
    agent: Agent,
    input: Record<string, unknown>,
    userId: string,
    runId: string,
    options: WorkerExecutorOptions,
    checkpoint?: RunCheckpoint
  ): Promise<WorkerExecutionResult> {
    const context = checkpoint ? ExecutionContext.fromSnapshot(checkpoint.context) : new ExecutionContext();
    const executionOrder = topologicalSort(agent.nodes);
    // Tracked in memory - run records may not store node outputs/files (minimal run logging)
    const outputNodeStates: Record<string, NodeState> = { ...checkpoint?.outputNodeStates };
    const allFiles: string[] = [...(checkpoint?.files ?? [])];
    // Completed/skipped nodes and pending human nodes - for the checkpoint if the run pauses
    const finishedNodeIds = new Set<string>(checkpoint?.finishedNodeIds);
    const waitingFor: HumanInputRequest[] = [];
    // Latest session notes - a resumed run must not start from stale notes
    let sessionNotes = options.sessionContext?.notes;

    // Build execution options
    const execOptions: ExecutionOptions = {
      providers: options.providers,
      workflowInput: input,
      runRepo: this.runRepo,
      agentRepo: this.agentRepo,
      messageRepo: this.messageRepo,
      memorySchemaRepo: this.memorySchemaRepo,
      memoryStoreRepo: this.memoryStoreRepo,
      scheduleService: this.managementServices.scheduleService,
      webhookService: this.managementServices.webhookService,
      userId,
      workspaceId: await resolveWorkspaceId(agent, input, userId, this.agentRepo), // For workspace-scoped resources
      currentRunId: runId, // For parent-child run linking
      resolvedSecrets: options.resolvedSecrets,
      resolvedVariables: options.resolvedVariables,
      scopeWorkspaceId: agent.workspaceId, // Services pre-resolve secrets/variables for agent.workspaceId
      resolveScope: options.resolveScope,
      callStack: new Set([agent.id]), // Initialize call stack with current agent
      sessionId: options.sessionContext?.sessionId,
      messages: options.sessionContext?.messages,
      sessionNotes,
      onSessionNotesUpdate: async (notes) => {
        sessionNotes = notes;
        await options.sessionContext?.onNotesUpdate?.(notes);
      },
      maxNotesLength: options.sessionContext?.maxNotesLength,
      onSubAgentNodeEvent: this.callbacks.onSubAgentNodeEvent,
      onToolCallEvent: this.callbacks.onToolCallEvent,
      clientTools: options.clientTools,
      requestClientTool: options.requestClientTool,
      humanResponses: options.humanResponses,
    };

    // Returns error message if the node failed, NODE_SUSPENDED if it waits for a human, null otherwise
    const runNode = async (nodeId: string): Promise<string | null | typeof NODE_SUSPENDED> => {
      const rawNode = agent.nodes.find((n) => n.id === nodeId);
      if (!rawNode) return null;

      // Substitute {{var:KEY}} user variables in node inputs
      const node = options.resolvedVariables
        ? { ...rawNode, data: substituteVariables(rawNode.data, options.resolvedVariables) }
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
            output: { __skipped: true, reason: skipReason },
            error: null,
            startedAt: new Date(),
            completedAt: new Date(),
          });
          finishedNodeIds.add(nodeId);
          return null;
        }
      }

      // Update node state to running with input data
      const llmProvider = node.type === 'llm'
        ? (node.data as { provider?: LLMProvider }).provider
        : undefined;
      const providerEntry = llmProvider ? options.providers[llmProvider] : undefined;
      await this.runRepo.updateNodeState(runId, nodeId, {
        nodeType: node.type,
        status: 'running',
        input: safeClone(node.data),
        ...(providerEntry?.configId && {
          providerConfig: { id: providerEntry.configId, name: providerEntry.name ?? '' },
        }),
        startedAt: new Date(),
      });
      this.callbacks.onNodeStarted(nodeId, node.type);

      const nodeHandler = getNode(node.type);

      // Compute which output paths downstream nodes need (for SSE early termination)
      const requiredOutputPaths = extractRequiredOutputPaths(agent.nodes, nodeId);
      const nodeExecOptions = requiredOutputPaths.length > 0
        ? { ...execOptions, requiredOutputPaths, fileRepo: this.fileRepo }
        : { ...execOptions, fileRepo: this.fileRepo };

      try {
        const result = await nodeHandler.execute(node, context, nodeExecOptions);

        // Cancelled during execution - scheduler reports the run as cancelled
        if (this.shouldStop()) {
          return null;
        }

        // Keep raw output in context (including base64) for downstream nodes
        // This allows LLM nodes to use images for vision, etc.
        // File extraction happens only at output node when needed

        // For MongoDB storage, strip base64 to avoid bloating the run document
        const outputForStorage = result.outputs && typeof result.outputs === 'object'
          ? stripBase64ForStorage(result.outputs as Record<string, unknown>)
          : result.outputs;

        // Update node state to completed
        const nodeState: Partial<NodeState> = {
          status: 'completed',
          output: safeClone(outputForStorage),
          state: safeClone(result.state),
          files: result.files,
          completedAt: new Date(),
        };
        await this.runRepo.updateNodeState(runId, nodeId, nodeState);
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
            await this.runRepo.addUsage(runId, nodeData.provider, outputs.usage);
          }
        }

        finishedNodeIds.add(nodeId);
        this.callbacks.onNodeCompleted(nodeId, node.type, nodeState);
      }
      catch (error) {
        if (error instanceof HumanInputRequired) {
          const request: HumanInputRequest = {
            nodeId,
            prompt: error.prompt,
            ...(error.choices && { choices: error.choices }),
            requestedAt: new Date(),
          };
          waitingFor.push(request);
          await this.runRepo.updateNodeState(runId, nodeId, {
            status: 'waiting',
            output: { prompt: request.prompt, choices: request.choices },
          });
          return NODE_SUSPENDED;
        }

        const errorMessage = error instanceof Error ? error.message : String(error);

        // Build error details
        let errorDetails: NodeErrorDetails | undefined;
        if (error instanceof NodeExecutionError) {
          errorDetails = {
            message: error.message,
            stack: error.stack,
            request: error.context.request,
            response: error.context.response,
            cause: error.originalError?.message,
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
        this.callbacks.onNodeFailed(nodeId, node.type, errorMessage);

        return errorMessage;
      }
      return null;
    };

    try {
      const scheduled = await runNodesConcurrently(agent.nodes, executionOrder, runNode, {
        shouldStop: () => this.shouldStop(),
        maxParallel: options.maxParallelNodes,
      });
      if (scheduled.status === 'cancelled') {
        await this.runRepo.updateStatus(runId, 'cancelled');
        return { output: {}, status: 'cancelled' };
      }
      // Final status writes are compare-and-set: rejected when the run was cancelled meanwhile
      if (scheduled.status === 'failed') {
        if (!await this.runRepo.fail(runId, scheduled.error)) return CANCELLED_RESULT;
        return { output: {}, status: 'failed', error: scheduled.error };
      }
      if (scheduled.status === 'suspended') {
        const sessionContext = options.sessionContext;
        const nextCheckpoint: RunCheckpoint = {
          version: 1,
          agent,
          input,
          userId,
          context: context.toSnapshot(),
          finishedNodeIds: [...finishedNodeIds],
          outputNodeStates,
          files: allFiles,
          sessionContext: sessionContext && {
            sessionId: sessionContext.sessionId,
            messages: sessionContext.messages,
            notes: sessionNotes,
            maxNotesLength: sessionContext.maxNotesLength,
          },
          maxParallelNodes: options.maxParallelNodes,
        };
        if (!await this.runRepo.suspend(runId, waitingFor, JSON.stringify(safeClone(nextCheckpoint)))) {
          return CANCELLED_RESULT;
        }
        return { output: {}, status: 'waiting', waitingFor };
      }

      // Get output from output nodes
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

      if (!await this.runRepo.complete(runId, output, allFiles.length > 0 ? allFiles : undefined)) {
        return CANCELLED_RESULT;
      }
      // Minimal run logging stores no output - return resolved values to the caller instead of nodeRefs
      return {
        output: this.runRepo instanceof MinimalRunRepository ? resolvedOutput : output,
        status: 'completed',
        files: allFiles.length > 0 ? allFiles : undefined,
      };
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!await this.runRepo.fail(runId, errorMessage)) return CANCELLED_RESULT;
      return { output: {}, status: 'failed', error: errorMessage };
    }
  }
}
