import { fork, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import type { Agent } from '../../domain/entities/Agent.js';
import type { Run, HumanInputRequest } from '../../domain/entities/Run.js';
import type { ToolCall } from '../../domain/entities/Message.js';
import type { ToolCallEvent } from '../nodes/base.js';
import type { IRunRepository } from '../../domain/interfaces/repositories/IRunRepository.js';
import type { ProviderConfig } from '../nodes/index.js';

// Re-export for convenience
export type { ProviderConfig };
import type { WorkerMessage, WorkerExecutionConfig, SessionContext, ResumeConfig } from './messages.js';
import type { ClientToolDefinition } from '../tools/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface RunManagerConfig {
  mongoUri: string;
  /** Timeout in ms before SIGKILL after SIGTERM (default: 5000) */
  killTimeout?: number;
}

export interface StartRunOptions {
  agent: Agent;
  input: Record<string, unknown>;
  userId: string;
  /** Provider config (API keys, etc.) - user-specific */
  providers: ProviderConfig;
  resolvedSecrets?: Record<string, string>;
  resolvedVariables?: Record<string, string>;
  /** Session context for chat-based execution */
  sessionContext?: SessionContext;
  /** Max workflow nodes executed in parallel */
  maxParallelNodes?: number;
  /** Tools executed by the client (UI); results are posted back via submitClientToolResult */
  clientTools?: ClientToolDefinition[];
  /** Continue a waiting run (already claimed as 'running') from its checkpoint */
  resume?: ResumeConfig;
}

interface ActiveRun {
  process: ChildProcess;
  runId: string;
  startedAt: Date;
  /** Client tool calls sent to the UI and not answered yet */
  pendingClientToolCalls: Set<string>;
  /** Agent uses minimal run logging - store errors as 'error' */
  minimalRunLogging: boolean;
  killTimer?: NodeJS.Timeout;
  completionPromise?: {
    resolve: (result: RunCompletionResult) => void;
    reject: (error: Error) => void;
  };
}

export interface RunCompletionResult {
  status: 'completed' | 'failed' | 'cancelled' | 'waiting';
  output?: Record<string, unknown>;
  files?: string[];
  error?: string;
  // Human nodes the run is paused on (status 'waiting'); the worker has exited
  waitingFor?: HumanInputRequest[];
  // Top-level tool calls seen before cancellation (the killed worker can't report node outputs)
  toolCalls?: ToolCall[];
}

/**
 * Apply the worker's completion result to the run read from DB.
 * Runs with minimal run logging store no output/files - the worker reports them in memory.
 */
export function withCompletionResult(run: Run, result: RunCompletionResult): Run {
  if (result.status !== 'completed' || !result.output) {
    return run;
  }
  return { ...run, output: result.output, files: result.files ?? run.files };
}

export interface CancelRunResult {
  cancelled: boolean;
  cancelledChildRunIds: string[];
}

/**
 * Manages child processes for agent run execution.
 * Each run executes in an isolated child process for:
 * - Memory isolation
 * - Clean cancellation via process termination
 * - Crash isolation (worker crash doesn't affect main server)
 */
export class RunManager extends EventEmitter {
  private activeRuns = new Map<string, ActiveRun>();
  private config: Required<RunManagerConfig>;
  private runRepo: IRunRepository;

  constructor(runRepo: IRunRepository, config: RunManagerConfig) {
    super();
    this.runRepo = runRepo;
    this.config = {
      ...config,
      killTimeout: config.killTimeout ?? 5000,
    };
  }

  /**
   * Start a new run in a child process
   */
  async startRun(runId: string, options: StartRunOptions): Promise<void> {
    if (this.activeRuns.has(runId)) {
      throw new Error(`Run ${runId} is already active`);
    }

    const workerPath = join(__dirname, 'executor-worker.js');

    const child = fork(workerPath, [], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        NODE_ENV: process.env['NODE_ENV'],
      },
    });

    const activeRun: ActiveRun = {
      process: child,
      runId,
      startedAt: new Date(),
      pendingClientToolCalls: new Set(),
      minimalRunLogging: options.agent.settings?.minimalRunLogging === true,
    };
    this.activeRuns.set(runId, activeRun);

    // Handle worker messages
    child.on('message', (msg: WorkerMessage) => {
      this.handleWorkerMessage(runId, msg);
    });

    // Handle worker exit
    child.on('exit', (code, signal) => {
      this.handleWorkerExit(runId, code, signal);
    });

    // Handle worker errors
    child.on('error', (error) => {
      this.emit('error', { runId, error });
      this.cleanup(runId);
    });

    // Capture stdout/stderr for debugging
    child.stdout?.on('data', (data: Buffer) => {
      this.emit('log', { runId, level: 'info', message: data.toString() });
    });

    child.stderr?.on('data', (data: Buffer) => {
      this.emit('log', { runId, level: 'error', message: data.toString() });
    });

    // Send start message
    const config: WorkerExecutionConfig = {
      runId,
      agent: options.agent,
      input: options.input,
      userId: options.userId,
      providers: options.providers,
      mongoUri: this.config.mongoUri,
      resolvedSecrets: options.resolvedSecrets,
      resolvedVariables: options.resolvedVariables,
      sessionContext: options.sessionContext,
      maxParallelNodes: options.maxParallelNodes,
      clientTools: options.clientTools,
      resume: options.resume,
    };

    child.send({ type: 'start', config });
  }

  /**
   * Start a run and wait for completion
   * Returns when the run completes, fails, or is cancelled
   */
  async executeAndWait(runId: string, options: StartRunOptions): Promise<RunCompletionResult> {
    // Subscribe before starting so a fast run can't complete unnoticed
    const completionPromise = this.waitForCompletion(runId);

    // Start the run
    await this.startRun(runId, options);

    // Wait for completion
    return completionPromise;
  }

  /**
   * Resolve when the run completes, fails, is cancelled, or pauses on human nodes ('waiting').
   * Subscribe before startRun() - events of already finished runs are not replayed.
   */
  waitForCompletion(runId: string): Promise<RunCompletionResult> {
    return new Promise<RunCompletionResult>((resolve) => {
      let resolved = false;

      // Top-level tool calls by id, in start order; unfinished calls count as failed
      const toolCalls = new Map<string, ToolCall>();

      const cleanup = () => {
        this.removeListener('tool-call', onToolCall);
        this.removeListener('run-completed', onComplete);
        this.removeListener('run-failed', onFail);
        this.removeListener('run-cancelled', onCancel);
        this.removeListener('run-waiting', onWaiting);
        this.removeListener('worker-exit', onWorkerExit);
      };

      const safeResolve = (result: RunCompletionResult) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve(result);
      };

      const onComplete = (event: { runId: string; output?: Record<string, unknown>; files?: string[] }) => {
        if (event.runId === runId) {
          safeResolve({ status: 'completed', output: event.output, files: event.files });
        }
      };

      const onFail = (event: { runId: string; error: string }) => {
        if (event.runId === runId) {
          safeResolve({ status: 'failed', error: event.error });
        }
      };

      const onCancel = (event: { runId: string }) => {
        if (event.runId === runId) {
          safeResolve({ status: 'cancelled', toolCalls: toolCalls.size > 0 ? [...toolCalls.values()] : undefined });
        }
      };

      const onWaiting = (event: { runId: string; waitingFor: HumanInputRequest[] }) => {
        if (event.runId === runId) {
          safeResolve({ status: 'waiting', waitingFor: event.waitingFor });
        }
      };

      const onToolCall = (event: { runId: string; event: ToolCallEvent }) => {
        if (event.runId === runId && event.event.path.length === 1) {
          const { toolCallId, name, status } = event.event;
          toolCalls.set(toolCallId, { id: toolCallId, name, status: status === 'completed' ? 'completed' : 'failed' });
        }
      };

      // Fallback: if worker exits without sending completion message, resolve with error
      const onWorkerExit = (event: { runId: string; code: number | null; signal: string | null }) => {
        if (event.runId === runId && !resolved) {
          const errorMsg = event.signal
            ? `Worker exited with signal ${event.signal}`
            : `Worker exited with code ${event.code}`;
          safeResolve({ status: 'failed', error: errorMsg });
        }
      };

      this.on('tool-call', onToolCall);
      this.on('run-completed', onComplete);
      this.on('run-failed', onFail);
      this.on('run-cancelled', onCancel);
      this.on('run-waiting', onWaiting);
      this.on('worker-exit', onWorkerExit);
    });
  }

  /**
   * Cancel a running execution
   * Immediately kills the worker process. handleWorkerExit handles DB cleanup.
   * Returns cancelled status and IDs of any cancelled child runs.
   */
  async cancelRun(runId: string): Promise<CancelRunResult> {
    const activeRun = this.activeRuns.get(runId);
    if (!activeRun) {
      // No worker: waiting on human nodes, about to (re)start, or orphaned.
      // Compare-and-set: rejected if the run finished meanwhile; a worker that is about to start
      // sees the cancelled status on startup and exits without running nodes
      if (!await this.runRepo.updateStatus(runId, 'cancelled')) {
        return { cancelled: false, cancelledChildRunIds: [] };
      }
      const cancelledChildRunIds = await this.runRepo.cancelChildRuns(runId, 'Run was cancelled');
      this.emit('run-cancelled', { runId });
      return { cancelled: true, cancelledChildRunIds };
    }

    const { process: child } = activeRun;

    // Update status to cancelling, then kill immediately - rejected if the run already finished
    // handleWorkerExit will update to 'cancelled' and cancel children
    if (!await this.runRepo.updateStatus(runId, 'cancelling')) {
      // Worker just paused the run on human nodes and is exiting: cancel the waiting run directly.
      // Its 'waiting' message still arrives - outcome handlers re-read the run and see 'cancelled'
      if (!await this.runRepo.updateStatus(runId, 'cancelled')) {
        return { cancelled: false, cancelledChildRunIds: [] };
      }
      return { cancelled: true, cancelledChildRunIds: await this.runRepo.cancelChildRuns(runId, 'Run was cancelled') };
    }
    child.kill('SIGKILL');

    // Cancel child runs immediately
    const cancelledChildRunIds = await this.runRepo.cancelChildRuns(runId, 'Parent run was cancelled');

    return { cancelled: true, cancelledChildRunIds };
  }

  /**
   * Deliver a client tool result to the worker waiting on it.
   * Returns false if the run is not active or the call is not pending (late/duplicate/unknown).
   */
  submitClientToolResult(runId: string, toolCallId: string, result: unknown): boolean {
    const activeRun = this.activeRuns.get(runId);
    if (!activeRun?.pendingClientToolCalls.delete(toolCallId)) {
      return false;
    }
    activeRun.process.send({ type: 'client-tool-result', toolCallId, result });
    return true;
  }

  /**
   * Check if a run is currently active
   */
  isRunActive(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  /**
   * Get all active run IDs
   */
  getActiveRunIds(): string[] {
    return Array.from(this.activeRuns.keys());
  }

  /**
   * Get count of active runs
   */
  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  /**
   * Gracefully shutdown all active runs
   */
  async shutdown(): Promise<void> {
    const runIds = this.getActiveRunIds();
    await Promise.all(runIds.map((id) => this.cancelRun(id)));

    // Wait for all processes to exit
    await new Promise<void>((resolve) => {
      const checkInterval = setInterval(() => {
        if (this.activeRuns.size === 0) {
          clearInterval(checkInterval);
          resolve();
        }
      }, 100);
      // Force resolve after kill timeout + buffer
      setTimeout(() => {
        clearInterval(checkInterval);
        resolve();
      }, this.config.killTimeout + 1000);
    });
  }

  private handleWorkerMessage(runId: string, msg: WorkerMessage): void {
    this.emit('message', { runId, message: msg });

    switch (msg.type) {
    case 'started':
      this.emit('run-started', { runId });
      break;

    case 'node-started':
      this.emit('node-started', { runId, nodeId: msg.nodeId, nodeType: msg.nodeType });
      break;

    case 'node-completed':
      this.emit('node-completed', { runId, nodeId: msg.nodeId, nodeType: msg.nodeType, state: msg.state });
      break;

    case 'node-failed':
      this.emit('node-failed', { runId, nodeId: msg.nodeId, nodeType: msg.nodeType, error: msg.error });
      break;

    case 'node-skipped':
      this.emit('node-skipped', { runId, nodeId: msg.nodeId, nodeType: msg.nodeType });
      break;

    case 'subagent-node':
      this.emit('subagent-node', { runId, event: msg.event });
      break;

    case 'client-tool-call':
      this.activeRuns.get(runId)?.pendingClientToolCalls.add(msg.call.toolCallId);
      this.emit('client-tool-call', { runId, call: msg.call });
      break;

    case 'tool-call':
      this.emit('tool-call', { runId, event: msg.event });
      break;

    case 'waiting':
      this.emit('run-waiting', { runId, waitingFor: msg.waitingFor });
      this.cleanup(runId);
      break;

    case 'completed':
      this.emit('run-completed', { runId, output: msg.output, files: msg.files });
      this.cleanup(runId);
      break;

    case 'failed':
      this.emit('run-failed', { runId, error: msg.error });
      this.cleanup(runId);
      break;

    case 'cancelled':
      this.emit('run-cancelled', { runId });
      this.cleanup(runId);
      break;
    }
  }

  private async handleWorkerExit(runId: string, code: number | null, signal: string | null): Promise<void> {
    const activeRun = this.activeRuns.get(runId);

    // Clear kill timer if set
    if (activeRun?.killTimer) {
      clearTimeout(activeRun.killTimer);
    }

    // If process exited unexpectedly (not via our cleanup), mark as failed
    if (this.activeRuns.has(runId)) {
      const run = await this.runRepo.findById(runId);

      if (run && run.status === 'running') {
        // Unexpected exit while running
        const errorMsg = signal
          ? `Worker killed by signal ${signal}`
          : `Worker exited with code ${code}`;
        await this.runRepo.fail(runId, activeRun?.minimalRunLogging ? 'error' : errorMsg);
        this.emit('run-failed', { runId, error: errorMsg });
      }
      else if (run && run.status === 'cancelling') {
        // Expected exit due to cancellation
        await this.runRepo.updateStatus(runId, 'cancelled');
        this.emit('run-cancelled', { runId });
      }

      this.cleanup(runId);
    }

    this.emit('worker-exit', { runId, code, signal });
  }

  private cleanup(runId: string): void {
    const activeRun = this.activeRuns.get(runId);
    if (activeRun?.killTimer) {
      clearTimeout(activeRun.killTimer);
    }
    this.activeRuns.delete(runId);
  }
}
