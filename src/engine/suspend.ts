import type { Agent } from '../domain/entities/Agent.js';
import type { NodeState, HumanInputRequest } from '../domain/entities/Run.js';
import type { ExecutionContextSnapshot } from './context.js';
import type { SessionContext } from './worker/messages.js';

/**
 * Thrown by a node that waits for a person: a human node, or a node whose sub-agent run paused
 * (agent node, LLM agent tool). The executor marks the node 'waiting', checkpoints the run and pauses
 * it; a paused sub-agent run makes its caller throw again, so the pause reaches the top-level run.
 * On resume the node runs again with `options.resumeState` = the state passed here.
 */
export class RunSuspended extends Error {
  constructor(
    readonly requests: HumanInputRequest[],
    /** JSON-serializable node state to continue from (e.g. the child run to resume) */
    readonly resumeState?: unknown
  ) {
    super('Waiting for human input');
    this.name = 'RunSuspended';
  }
}

/**
 * Everything needed to continue a paused run, stored (as JSON) on the run - top-level and sub-agent runs.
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
  /** Resume state of each waiting node (RunSuspended.resumeState) */
  suspendedNodes: Record<string, unknown>;
  outputNodeStates: Record<string, NodeState>;
  files: string[];
  sessionContext?: SessionContext;
  maxParallelNodes?: number;
}

/** Id of the request of a human node - unique across nested runs, stable when the node pauses again */
export const humanRequestId = (runId: string, nodeId: string): string => `${runId}_${nodeId}`;
