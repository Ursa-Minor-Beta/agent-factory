import type { Agent } from '../../domain/entities/Agent.js';
import type { NodeState, HumanInputRequest, HumanInputResponse } from '../../domain/entities/Run.js';
import type { ExecutionContextSnapshot } from '../context.js';
import type { ProviderConfig } from '../nodes/index.js';
import type { SubAgentNodeEvent, ClientToolCall, ToolCallEvent } from '../nodes/base.js';
import type { ClientToolDefinition } from '../tools/types.js';

/**
 * Chat message for session context
 */
export interface ChatMessageContext {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Session context for chat-based execution
 */
export interface SessionContext {
  sessionId: string;
  messages?: ChatMessageContext[];
  /** LLM-managed notes/scratchpad - persists important context */
  notes?: string;
  /** Max length for session notes (default: 8000) */
  maxNotesLength?: number;
}

/**
 * Configuration passed to worker for execution
 */
export interface WorkerExecutionConfig {
  runId: string;
  agent: Agent;
  input: Record<string, unknown>;
  userId: string;
  providers: ProviderConfig;
  mongoUri: string;
  resolvedSecrets?: Record<string, string>;
  resolvedVariables?: Record<string, string>;
  /** Session context for chat-based execution */
  sessionContext?: SessionContext;
  /** Max workflow nodes executed in parallel */
  maxParallelNodes?: number;
  /** Tools executed by the client (UI); results arrive via 'client-tool-result' */
  clientTools?: ClientToolDefinition[];
  /** Continue a waiting run from its checkpoint instead of starting from scratch */
  resume?: ResumeConfig;
}

/**
 * Everything needed to continue a run paused on human nodes, stored (as JSON) on the run.
 * Secrets, variables and providers are not stored - they are resolved again on resume.
 */
export interface RunCheckpoint {
  version: 1;
  /** Agent as it was when the run started - later edits don't affect the paused run */
  agent: Agent;
  input: Record<string, unknown>;
  userId: string;
  context: ExecutionContextSnapshot;
  /** Completed/skipped nodes - not executed again */
  finishedNodeIds: string[];
  outputNodeStates: Record<string, NodeState>;
  files: string[];
  sessionContext?: SessionContext;
  maxParallelNodes?: number;
}

export interface ResumeConfig {
  checkpoint: RunCheckpoint;
  /** Answers to human nodes by nodeId */
  humanResponses: Record<string, HumanInputResponse>;
}

/**
 * Messages sent from parent process to worker
 */
export type ParentMessage =
  | { type: 'start'; config: WorkerExecutionConfig }
  | { type: 'cancel' } // Request graceful shutdown
  | { type: 'client-tool-result'; toolCallId: string; result: unknown };

/**
 * Messages sent from worker to parent process
 */
export type WorkerMessage =
  | { type: 'started' }
  | { type: 'node-started'; nodeId: string; nodeType: string }
  | { type: 'node-completed'; nodeId: string; nodeType: string; state: Partial<NodeState> }
  | { type: 'node-failed'; nodeId: string; nodeType: string; error: string }
  | { type: 'node-skipped'; nodeId: string; nodeType: string }
  | { type: 'subagent-node'; event: SubAgentNodeEvent }
  | { type: 'client-tool-call'; call: ClientToolCall }
  | { type: 'tool-call'; event: ToolCallEvent }
  | { type: 'waiting'; waitingFor: HumanInputRequest[] }
  | { type: 'completed';output: Record<string, unknown>; files?: string[] }
  | { type: 'failed'; error: string }
  | { type: 'cancelled' };

/**
 * Type guard for ParentMessage
 */
export function isParentMessage(msg: unknown): msg is ParentMessage {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return m.type === 'start' || m.type === 'cancel' || m.type === 'client-tool-result';
}

/**
 * Type guard for WorkerMessage
 */
export function isWorkerMessage(msg: unknown): msg is WorkerMessage {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return (
    m.type === 'started' ||
    m.type === 'node-started' ||
    m.type === 'node-completed' ||
    m.type === 'node-failed' ||
    m.type === 'node-skipped' ||
    m.type === 'subagent-node' ||
    m.type === 'client-tool-call' ||
    m.type === 'tool-call' ||
    m.type === 'waiting' ||
    m.type === 'completed' ||
    m.type === 'failed' ||
    m.type === 'cancelled'
  );
}
