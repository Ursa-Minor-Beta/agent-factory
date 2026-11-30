import type { HumanInputRequest } from '../domain/entities/Run.js';
import type { IRunRepository } from '../domain/interfaces/repositories/IRunRepository.js';
import type { SubAgentNodeEvent, ClientToolCall, ToolCallEvent } from '../engine/nodes/base.js';
import { withCompletionResult, type RunManager, type RunCompletionResult } from '../engine/worker/index.js';
import type { ChatResult, SessionService } from './session.service.js';
import { getNodeStatusText } from '../engine/nodes/definitions.js';

/**
 * SSE event of a run. Ids grow across all runs of this process, so a reconnecting client
 * passes its last id (Last-Event-ID) and gets only what it missed.
 *
 * Events: status, subagent-status, tool-call, client-tool-call (progress);
 * waiting (paused on human nodes - the stream stays open, the run continues on the same runId
 * once answered); done / error (run finished).
 */
export interface RunStreamEvent {
  id: number;
  event: string;
  data: unknown;
}

export type RunStreamListener = (event: RunStreamEvent) => void;

/** Outcome event of a run segment (start/resume -> pause or finish), e.g. the chat turn result */
export interface RunOutcomeEvent {
  event: 'waiting' | 'done' | 'error';
  data: unknown;
}

interface RunStream {
  events: RunStreamEvent[];
  listeners: Set<RunStreamListener>;
  /** Last event is waiting/done/error - buffer is dropped after the retention period */
  settled: boolean;
  evictTimer?: NodeJS.Timeout;
}

// Keep events of settled runs for late subscribers / reconnects
const RETENTION_MS = 10 * 60 * 1000;

/** Chat turn result as stream event: paused on human nodes -> 'waiting', otherwise 'done' */
export const chatOutcome = (result: ChatResult): RunOutcomeEvent => ({
  event: result.waiting ? 'waiting' : 'done',
  data: result,
});

export const isFinalRunEvent = (event: string): boolean => event === 'done' || event === 'error';

/** Computes the outcome event of a run segment nobody tracks, from the run's stored state */
export type RunOutcomeResolver = (runId: string, result: RunCompletionResult) => Promise<RunOutcomeEvent>;

/**
 * Central handling of run outcomes nobody tracks: a resumed run finishing or pausing again,
 * a cancel while waiting, API/webhook/schedule runs. Reads the run (the stored status wins over
 * the event - e.g. a run cancelled while its worker was reporting 'waiting'), reconciles the chat
 * session's 'waiting' message and returns the stream event.
 */
export function createRunOutcomeResolver(runRepo: IRunRepository, sessionService: SessionService): RunOutcomeResolver {
  return async (runId, result) => {
    const stored = await runRepo.findById(runId);
    if (!stored) {
      return { event: 'error', data: { code: 'NOT_FOUND', message: 'Run not found', runId } };
    }
    const run = withCompletionResult(stored, result);

    const chatResult = await sessionService.reconcileRunMessage(run); // throws if the run failed
    if (chatResult) {
      return chatOutcome(chatResult);
    }
    switch (run.status) {
    case 'waiting':
      return { event: 'waiting', data: { runId, waiting: run.waitingFor ?? [] } };
    case 'failed':
      return { event: 'error', data: { code: 'AGENT_EXECUTION_ERROR', message: run.error, runId } };
    case 'cancelled':
      return { event: 'done', data: { runId, status: 'cancelled', cancelled: true } };
    default:
      return { event: 'done', data: { runId, status: run.status } };
    }
  };
}

/**
 * Buffers RunManager events per run and fans them out to SSE subscribers (GET /api/runs/:id/events).
 * Starting a run and streaming it are separate: any number of clients can subscribe to a run,
 * at any time, and keep following it across a human-node pause and resume.
 * In-memory - single instance deployment.
 */
export class RunEventsService {
  private streams = new Map<string, RunStream>();
  // Runs whose current segment outcome is published via track() instead of the resolver
  private tracked = new Set<string>();
  private nextId = 1;

  constructor(runManager: RunManager, resolveOutcome: RunOutcomeResolver) {
    const statusOf = (status: string) => (e: { runId: string; nodeId: string; nodeType: string }) => {
      this.publish(e.runId, 'status', {
        nodeId: e.nodeId,
        status,
        statusText: status === 'started' ? getNodeStatusText(e.nodeType) : '',
      });
    };
    runManager.on('node-started', statusOf('started'));
    runManager.on('node-completed', statusOf('completed'));
    runManager.on('node-failed', statusOf('failed'));
    runManager.on('node-skipped', statusOf('skipped'));

    runManager.on('subagent-node', ({ runId, event }: { runId: string; event: SubAgentNodeEvent }) => {
      this.publish(runId, 'subagent-status', {
        agentId: event.agentId,
        agentName: event.agentName,
        path: formatSubAgentPath(event.path),
        nodeId: event.nodeId,
        nodeType: event.nodeType,
        status: event.status,
        statusText: event.status === 'started' ? getNodeStatusText(event.nodeType) : '',
        ...(event.error ? { error: event.error } : {}),
      });
    });
    runManager.on('client-tool-call', ({ runId, call }: { runId: string; call: ClientToolCall }) => {
      this.publish(runId, 'client-tool-call', { runId, ...call });
    });
    runManager.on('tool-call', ({ runId, event }: { runId: string; event: ToolCallEvent }) => {
      this.publish(runId, 'tool-call', { ...event, path: formatSubAgentPath(event.path) });
    });

    // Outcomes nobody tracks go through the central resolver
    const resolve = (runId: string, result: RunCompletionResult) => {
      if (!this.tracked.has(runId)) this.track(runId, resolveOutcome(runId, result));
    };
    runManager.on('run-waiting', ({ runId, waitingFor }: { runId: string; waitingFor: HumanInputRequest[] }) => {
      resolve(runId, { status: 'waiting', waitingFor });
    });
    runManager.on('run-completed', ({ runId, output, files }: { runId: string; output?: Record<string, unknown>; files?: string[] }) => {
      resolve(runId, { status: 'completed', output, files });
    });
    runManager.on('run-failed', ({ runId, error }: { runId: string; error: string }) => {
      resolve(runId, { status: 'failed', error });
    });
    runManager.on('run-cancelled', ({ runId }: { runId: string }) => {
      resolve(runId, { status: 'cancelled' });
    });
  }

  /**
   * Publish the outcome of the current run segment (start -> pause/finish) from `outcome` instead
   * of the central resolver - for callers that save the outcome themselves (chat turn). Call right
   * after starting the run.
   */
  track(runId: string, outcome: Promise<RunOutcomeEvent>): void {
    this.tracked.add(runId);
    outcome
      .catch((err: Error & { code?: string }) => ({
        event: 'error' as const,
        data: { code: err.code ?? 'AGENT_EXECUTION_ERROR', message: err.message, runId },
      }))
      .then(({ event, data }) => {
        this.tracked.delete(runId);
        this.publish(runId, event, data);
      });
  }

  /**
   * Subscribe to a run: returns buffered events after `afterId` (replay) and calls `listener` for new ones.
   */
  subscribe(runId: string, afterId: number, listener: RunStreamListener): { replay: RunStreamEvent[]; unsubscribe: () => void } {
    const stream = this.getStream(runId);
    stream.listeners.add(listener);
    return {
      replay: stream.events.filter((e) => e.id > afterId),
      unsubscribe: () => {
        stream.listeners.delete(listener);
        if (stream.listeners.size === 0 && stream.settled && !stream.evictTimer) {
          this.streams.delete(runId);
        }
      },
    };
  }

  private publish(runId: string, event: string, data: unknown): void {
    const stream = this.getStream(runId);
    const entry: RunStreamEvent = { id: this.nextId++, event, data };
    stream.events.push(entry);

    clearTimeout(stream.evictTimer);
    stream.evictTimer = undefined;
    stream.settled = event === 'waiting' || isFinalRunEvent(event);
    if (stream.settled) {
      stream.evictTimer = setTimeout(() => {
        stream.evictTimer = undefined;
        // Subscribers still attached (e.g. waiting for a human answer) keep the stream, not the old events
        if (stream.listeners.size > 0) stream.events = [];
        else this.streams.delete(runId);
      }, RETENTION_MS);
      stream.evictTimer.unref();
    }

    for (const listener of stream.listeners) {
      listener(entry);
    }
  }

  private getStream(runId: string): RunStream {
    let stream = this.streams.get(runId);
    if (!stream) {
      stream = { events: [], listeners: new Set(), settled: false };
      this.streams.set(runId, stream);
    }
    return stream;
  }
}

// [topNode, agentA, nodeA, agentB, nodeB] -> "topNode / agentA: nodeA / agentB: nodeB"
function formatSubAgentPath(path: string[]): string {
  const [topNodeId, ...rest] = path;
  const segments = [topNodeId];
  for (let i = 0; i < rest.length; i += 2) {
    segments.push(`${rest[i]}: ${rest[i + 1]}`);
  }
  return segments.join(' / ');
}
