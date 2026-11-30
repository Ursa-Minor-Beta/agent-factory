import type { RunUsage } from '../../engine/nodes/llm/types.js';
import type { NodeType } from './Agent.js';

export type RunStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelling' | 'cancelled';
export type NodeStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'skipped';

export const RUN_STATUSES = ['pending', 'running', 'waiting', 'completed', 'failed', 'cancelling', 'cancelled'] as const satisfies readonly RunStatus[];
export const NODE_STATUSES = ['pending', 'running', 'waiting', 'completed', 'failed', 'skipped'] as const satisfies readonly NodeStatus[];

/**
 * Run lifecycle: target status -> statuses it may be reached from.
 * Repositories apply every status change as compare-and-set against this table, so concurrent
 * writers (worker finishing, cancel, human answer) can't overwrite each other - the loser's write
 * is rejected (returns null) and it must re-read the run. Terminal statuses are never left.
 *
 *   pending -> running -> completed | failed
 *                 |  ^ (answer)
 *                 v  |
 *               waiting
 *   pending | running | waiting | cancelling -> cancelled;  running -> cancelling (worker being stopped)
 */
export const RUN_STATUS_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  pending: [],
  running: ['pending', 'waiting'],
  waiting: ['running'],
  completed: ['running'],
  failed: ['pending', 'running', 'waiting'],
  cancelling: ['running'],
  cancelled: ['pending', 'running', 'waiting', 'cancelling'],
};

export const isFinishedRunStatus = (status: RunStatus): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

/**
 * A human node waiting for an answer (run status 'waiting'). Requests of human nodes inside
 * sub-agents are listed on every run up to the top-level run; answer them there by `id`.
 */
export interface HumanInputRequest {
  /** Answer by this id: POST /api/runs/:topLevelRunId/human-input/:id */
  id: string;
  /** Run that contains the human node (a sub-agent run for nested requests) */
  runId: string;
  nodeId: string;
  /** [callerNodeId, agentName, ..., nodeId] from the top-level agent - just [nodeId] at top level */
  path: string[];
  prompt: string;
  /** Allowed answers - when set, the response must pick one of them */
  choices?: string[];
  requestedAt: Date;
}

/** Answer to a human node, becomes the node's output */
export interface HumanInputResponse {
  choice: string | null;
  data: unknown;
  respondedBy: string;
  respondedAt: string; // ISO date - crosses the worker IPC boundary
}

export interface NodeErrorDetails {
  message: string;
  stack?: string;
  request?: {
    url?: string;
    method?: string;
    body?: unknown;
  };
  response?: {
    status?: number;
    statusText?: string;
    body?: string;
  };
  cause?: string;
  // Tool calls executed by an LLM node before it failed
  toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown>; result: unknown }>;
}

export interface NodeState {
  nodeType?: NodeType;
  // Provider config used for the LLM call (llm nodes only)
  providerConfig?: { id: string; name: string };
  status: NodeStatus;
  input: unknown;
  output: unknown;
  state?: unknown;
  files?: string[]; // Format: "inner:<fileId>:<fieldName>"
  error: string | null;
  errorDetails?: NodeErrorDetails | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

/**
 * What started a run.
 * Child runs: 'agent_node' | 'tool_call' (always paired with parentRunId).
 * Root runs: 'chat' | 'api' | 'schedule'. Runs created before this field existed have no trigger.
 */
export type RunTrigger =
  | { triggerType: 'agent_node'; nodeId: string }
  | { triggerType: 'tool_call'; nodeId: string; toolName?: string }
  | { triggerType: 'chat'; sessionId?: string }
  | { triggerType: 'api' }
  | { triggerType: 'webhook'; webhookId: string }
  | { triggerType: 'schedule'; scheduleId: string; scheduledFor: Date };

export type RunTriggerType = RunTrigger['triggerType'];

export const RUN_TRIGGER_TYPES = ['agent_node', 'tool_call', 'chat', 'api', 'schedule', 'webhook'] as const satisfies readonly RunTriggerType[];

export interface Run {
  id: string;
  agentId: string;
  /** Agent name (populated via aggregation) */
  agentName?: string;
  userId: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  files?: string[]; // All file refs from the run: "inner:<fileId>:<fieldName>"
  status: RunStatus;
  nodeStates: Record<string, NodeState>;
  error: string | null;
  startedAt: Date;
  completedAt: Date | null;
  sessionId?: string;
  // Parent-child relationship
  parentRunId?: string;
  triggeredBy?: RunTrigger;
  // Aggregated children (populated by queries, not stored)
  childRuns?: Run[];
  // All descendant IDs (children, grandchildren, ...)
  childRunIds?: string[];
  // Cumulative LLM usage by provider, including all descendants
  usage?: RunUsage;
  // Human nodes waiting for an answer (status 'waiting' only)
  waitingFor?: HumanInputRequest[];
}

/**
 * Lightweight run summary for list views.
 * Excludes heavy fields: input, output, nodeStates.
 */
export interface RunSummary {
  id: string;
  agentId: string;
  /** Agent name (populated via aggregation) */
  agentName?: string;
  userId: string;
  status: RunStatus;
  error: string | null;
  startedAt: Date;
  completedAt: Date | null;
  sessionId?: string;
  // Parent-child relationship
  parentRunId?: string;
  triggeredBy?: RunTrigger;
  // All descendant IDs (children, grandchildren, ...), not full data
  childRunIds?: string[];
  // Cumulative LLM usage by provider, including all descendants
  usage?: RunUsage;
  // Human nodes waiting for an answer (status 'waiting' only)
  waitingFor?: HumanInputRequest[];
}

export interface CreateRunDTO {
  agentId: string;
  userId: string;
  input: Record<string, unknown>;
  sessionId?: string;
  parentRunId?: string;
  triggeredBy?: RunTrigger;
}
