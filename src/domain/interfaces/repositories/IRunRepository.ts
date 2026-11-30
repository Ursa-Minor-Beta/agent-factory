import type { Run, RunSummary, CreateRunDTO, RunStatus, RunTriggerType, NodeState, HumanInputRequest } from '../../entities/Run.js';
import type { LLMProvider, RunUsage, TokenUsage } from '../../../engine/nodes/llm/types.js';

export interface RunQueryOptions {
  userId?: string;
  agentId?: string;
  sessionId?: string;
  status?: RunStatus;
  triggerType?: RunTriggerType;
  scheduleId?: string;
  startedAfter?: Date;
  startedBefore?: Date;
  sortBy?: 'startedAt' | 'completedAt';
  sortOrder?: 'asc' | 'desc';
  skip?: number;
  limit?: number;
  // Filter and aggregation options
  parentOnly?: boolean; // Only return runs without parentRunId
  includeChildren?: boolean; // Aggregate child runs into parent
}

export interface RunQueryResult {
  runs: Run[];
  total: number;
}

export interface RunSummaryQueryResult {
  runs: RunSummary[];
  total: number;
}

export interface RunWithChildrenQueryOptions {
  userId?: string;
  agentId?: string;
  sessionId?: string;
  status?: RunStatus;
  triggerType?: RunTriggerType;
  scheduleId?: string;
  startedAfter?: Date;
  startedBefore?: Date;
  sortBy?: 'startedAt' | 'completedAt';
  sortOrder?: 'asc' | 'desc';
  skip?: number;
  limit?: number;
}

export interface IRunRepository {
  findById(id: string): Promise<Run | null>;
  /**
   * Find run by ID with all child runs aggregated.
   * Returns run with childRuns populated (full child data).
   */
  findByIdWithChildren(id: string): Promise<Run | null>;
  findByAgentId(agentId: string, limit?: number): Promise<Run[]>;
  findByUserId(userId: string, limit?: number): Promise<Run[]>;
  findAll(options?: RunQueryOptions): Promise<RunQueryResult>;
  create(data: CreateRunDTO): Promise<Run>;
  /**
   * Status changes (updateStatus, complete, fail, suspend, claimWaiting) are compare-and-set against
   * RUN_STATUS_TRANSITIONS: they return null (and change nothing) when the run's current status may
   * not move to the target, e.g. completing a run that was cancelled meanwhile.
   */
  updateStatus(id: string, status: RunStatus, error?: string | null): Promise<Run | null>;
  updateNodeState(id: string, nodeId: string, state: Partial<NodeState>): Promise<Run | null>;
  setOutput(id: string, output: Record<string, unknown>): Promise<Run | null>;
  complete(id: string, output: Record<string, unknown>, files?: string[]): Promise<Run | null>;
  fail(id: string, error: string): Promise<Run | null>;
  /**
   * Pause a run on human nodes: status 'waiting' with the pending requests and a serialized checkpoint.
   * Finishing the run (complete/fail/cancel) removes both.
   */
  suspend(id: string, waitingFor: HumanInputRequest[], checkpoint: string): Promise<Run | null>;
  /** Serialized checkpoint of a waiting run (not returned by find* methods) */
  getCheckpoint(id: string): Promise<string | null>;
  /**
   * Atomically move a waiting run to 'running' if `requestId` is one of its pending requests (waitingFor[].id).
   * Returns false if the run is not waiting on it (already answered, cancelled, unknown node).
   */
  claimWaiting(id: string, requestId: string): Promise<boolean>;
  /**
   * Cancel a running execution.
   * Sets status to 'cancelling' if running, or 'cancelled' if pending.
   * Returns null if run not found or already completed/failed/cancelled.
   */
  cancel(id: string): Promise<Run | null>;
  /**
   * Find parent runs (no parentRunId) with their children aggregated.
   * Returns runs with childRuns populated.
   */
  findParentsWithChildren(options?: RunWithChildrenQueryOptions): Promise<RunQueryResult>;

  /**
   * Find all runs with summary projection (excludes input, output, nodeStates).
   * More efficient for list views.
   */
  findAllSummary(options?: RunQueryOptions): Promise<RunSummaryQueryResult>;

  /**
   * Find parent runs with child IDs only (not full child data).
   * Returns RunSummary with childRunIds populated.
   */
  findParentsWithChildIdsSummary(options?: RunWithChildrenQueryOptions): Promise<RunSummaryQueryResult>;

  /**
   * Atomically add LLM usage to the run's cumulative usage by provider.
   * Uses $inc to safely handle concurrent updates.
   */
  addUsage(id: string, provider: LLMProvider, usage: TokenUsage): Promise<Run | null>;

  /**
   * Roll a finished child run up into its parent:
   * appends the child + its descendants to childRunIds and adds the child's total usage.
   */
  rollUpChildRun(parentId: string, childRunIds: string[], usage?: RunUsage): Promise<void>;

  /**
   * Delete runs by ID(s), agentId(s), or userId.
   * At least one parameter must be provided.
   * Returns the number of deleted documents.
   */
  deleteBy(options: { id?: string | string[]; agentId?: string | string[]; userId?: string }): Promise<number>;

  /**
   * Cancel all active child runs (running/cancelling/pending) when parent exits.
   * Recursively cancels nested children. Returns IDs of cancelled runs.
   */
  cancelChildRuns(parentRunId: string, error?: string): Promise<string[]>;
}
