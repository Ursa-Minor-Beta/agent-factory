import { FastifyInstance } from 'fastify';
import { RunService, type HumanInputAnswer } from '../services/run.service.js';
import { isFinalRunEvent, type RunStreamEvent } from '../services/run-events.service.js';
import { openSse } from '../utils/sse.js';
import { container } from '../config/container.js';
import { requireAuth } from '../middleware/auth.js';
import type { RunStatus, RunTriggerType } from '../domain/entities/Run.js';
import { RUN_TRIGGER_TYPES, RUN_STATUSES, NODE_STATUSES } from '../domain/entities/Run.js';
import { NODE_TYPES } from '../domain/entities/Agent.js';

// Schemas
const errorSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
};

const nodeStateSchema = {
  type: 'object',
  properties: {
    nodeType: {type: 'string', enum: NODE_TYPES },
    providerConfig: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
      },
    },
    status: { type: 'string', enum: [...NODE_STATUSES] },
    input: {},
    output: {},
    state: {},
    error: { type: 'string', nullable: true },
    errorDetails: { type: 'object', nullable: true },
    startedAt: { type: 'string', format: 'date-time', nullable: true },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const triggeredBySchema = {
  type: 'object',
  properties: {
    triggerType: { type: 'string', enum: [...RUN_TRIGGER_TYPES] },
    nodeId: { type: 'string' },
    toolName: { type: 'string' },
    sessionId: { type: 'string' },
    scheduleId: { type: 'string' },
    scheduledFor: { type: 'string', format: 'date-time' },
    webhookId: { type: 'string' },
  },
};

// Cumulative LLM usage by provider (includes all descendant runs)
const usageSchema = {
  type: 'object',
  additionalProperties: {
    type: 'object',
    properties: {
      inputTokens: { type: 'number' },
      outputTokens: { type: 'number' },
      cachedTokens: { type: 'number' },
      reasoningTokens: { type: 'number' },
      cacheCreationTokens: { type: 'number' },
      cacheReadTokens: { type: 'number' },
    },
  },
};

// Human nodes a 'waiting' run is paused on
const waitingForSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Answer with POST /api/runs/:id/human-input/:requestId' },
      runId: { type: 'string', description: 'Run containing the human node (a sub-agent run for nested requests)' },
      nodeId: { type: 'string' },
      path: { type: 'array', items: { type: 'string' }, description: '[callerNodeId, agentName, ..., nodeId] from the top-level agent' },
      prompt: { type: 'string' },
      choices: { type: 'array', items: { type: 'string' } },
      requestedAt: { type: 'string', format: 'date-time' },
    },
  },
};

// Lightweight schema for list views (no input, output, nodeStates)
const runSummarySchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    agentId: { type: 'string' },
    agentName: { type: 'string' },
    userId: { type: 'string' },
    status: { type: 'string', enum: [...RUN_STATUSES] },
    serviceStatus: { type: 'string', enum: ['active', 'inactive'], description: 'Real-time process status from RunManager' },
    error: { type: 'string', nullable: true },
    startedAt: { type: 'string', format: 'date-time' },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
    sessionId: { type: 'string', nullable: true },
    parentRunId: { type: 'string' },
    triggeredBy: triggeredBySchema,
    childRunIds: { type: 'array', items: { type: 'string' } },
    usage: usageSchema,
    waitingFor: waitingForSchema,
  },
};

const runSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    agentId: { type: 'string' },
    agentName: { type: 'string' },
    userId: { type: 'string' },
    input: { type: 'object', additionalProperties: true },
    output: { type: 'object', additionalProperties: true, nullable: true },
    status: { type: 'string', enum: [...RUN_STATUSES] },
    nodeStates: { type: 'object', additionalProperties: nodeStateSchema },
    error: { type: 'string', nullable: true },
    startedAt: { type: 'string', format: 'date-time' },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
    sessionId: { type: 'string', nullable: true },
    parentRunId: { type: 'string' },
    triggeredBy: triggeredBySchema,
    childRuns: { type: 'array' }, // Recursive reference handled by Fastify
    childRunIds: { type: 'array', items: { type: 'string' } },
    usage: usageSchema,
    waitingFor: waitingForSchema,
  },
};

export async function runRoutes(app: FastifyInstance) {
  const runService = new RunService(
    container.runRepository,
    container.agentRepository,
    container.runManager,
    container.providerConfigRepository,
    container.userSecretRepository,
    container.userVariableRepository
  );


  // Get run by ID
  app.get('/api/runs/:id', {
    schema: {
      tags: ['runs'],
      summary: 'Get run by ID',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      querystring: {
        type: 'object',
        properties: {
          includeChildren: { type: 'boolean', default: false, description: 'Include full child runs data' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: runSchema,
          },
        },
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id } = request.params as { id: string };
    const { includeChildren } = request.query as { includeChildren?: boolean };

    const run = includeChildren
      ? await runService.getByIdWithChildren(userId, id)
      : await runService.getById(userId, id);

    return reply.send({
      success: true,
      data: run,
    });
  });

  // Submit a client tool result (answer to a "client-tool-call" SSE event)
  app.post('/api/runs/:id/tool-results', {
    schema: {
      tags: ['runs'],
      summary: 'Submit client tool result',
      description: 'Return the result of a client tool call to the running agent. The LLM receives `result` as the tool output.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Run ID from the client-tool-call event' },
        },
      },
      body: {
        type: 'object',
        required: ['toolCallId', 'result'],
        properties: {
          toolCallId: { type: 'string', description: 'Tool call ID from the client-tool-call event' },
          result: { description: 'Tool output passed to the LLM (any JSON value)' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
          },
        },
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        409: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: runId } = request.params as { id: string };
    const { toolCallId, result } = request.body as { toolCallId: string; result: unknown };

    const delivered = await runService.submitClientToolResult(userId, runId, toolCallId, result);
    if (!delivered) {
      return reply.status(409).send({
        success: false,
        error: {
          code: 'TOOL_CALL_NOT_PENDING',
          message: 'Run is not active or the tool call is not pending (already answered or timed out)',
        },
      });
    }

    return reply.send({ success: true });
  });

  // Answer a human node of a waiting run - resumes the run from its checkpoint
  app.post('/api/runs/:id/human-input/:requestId', {
    schema: {
      tags: ['runs'],
      summary: 'Answer a human input request',
      description: 'Answer a request of a top-level run with status "waiting" (run.waitingFor - also lists human nodes inside sub-agents). The run resumes in the background; follow it via GET /api/runs/:id/events. If other requests are still unanswered the run pauses again.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Run ID' },
          requestId: { type: 'string', description: 'Request id from run.waitingFor[].id' },
        },
      },
      body: {
        type: 'object',
        properties: {
          choice: { type: 'string', description: 'One of the node choices (required when the node has choices)' },
          data: { description: 'Free-form answer data (any JSON value), available as {{node:<nodeId>.data}}' },
        },
      },
      response: {
        202: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: runSchema,
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        409: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: runId, requestId } = request.params as { id: string; requestId: string };
    const answer = (request.body ?? {}) as HumanInputAnswer;

    // The outcome (event stream, chat message) is handled centrally - see createRunOutcomeResolver
    const run = await runService.respondToHumanInput(userId, runId, requestId, answer);

    return reply.status(202).send({ success: true, data: run });
  });

  // Follow a run: SSE stream of its events, across human-node pauses
  app.get('/api/runs/:id/events', {
    schema: {
      tags: ['runs'],
      summary: 'Stream run events (SSE)',
      description: [
        'Server-sent events of a run: status, subagent-status, tool-call, client-tool-call, waiting, done, error.',
        'Events carry ids - reconnect with the Last-Event-ID header (or ?after=<id>) to receive only missed events.',
        '"waiting" means the run paused on human nodes: the stream stays open and continues once they are answered (POST /api/runs/:id/human-input/:nodeId).',
        'The stream ends after "done" or "error". Subscribing to a finished run returns its final event right away.',
      ].join(' '),
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      querystring: {
        type: 'object',
        properties: {
          after: { type: 'integer', minimum: 0, description: 'Only events with a greater id (alternative to Last-Event-ID)' },
        },
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: runId } = request.params as { id: string };
    const { after } = request.query as { after?: number };
    const lastEventId = parseInt(String(request.headers['last-event-id'] ?? after ?? '0'), 10) || 0;

    // Ownership check before switching to SSE (errors are still plain JSON here)
    await runService.getById(userId, runId);

    let unsubscribe = () => {};
    const sse = openSse(request, reply, () => unsubscribe());

    let lastEvent: string | undefined;
    const forward = (e: RunStreamEvent) => {
      lastEvent = e.event;
      sse.send(e.event, e.data, e.id);
      if (isFinalRunEvent(e.event)) sse.end();
    };
    const subscription = container.runEvents.subscribe(runId, lastEventId, forward);
    unsubscribe = subscription.unsubscribe;
    subscription.replay.forEach(forward);
    if (lastEvent && isFinalRunEvent(lastEvent)) return;

    // Events no longer buffered (finished long ago, server restarted): report the stored state
    const run = await runService.getById(userId, runId);
    if (!container.runManager.isRunActive(runId) && lastEvent === undefined) {
      if (run.status === 'waiting') {
        sse.send('waiting', { runId, waiting: run.waitingFor ?? [] });
      }
      else if (run.status === 'failed') {
        forward({ id: 0, event: 'error', data: { code: 'AGENT_EXECUTION_ERROR', message: run.error, runId } });
      }
      else if (run.status === 'completed' || run.status === 'cancelled') {
        forward({ id: 0, event: 'done', data: { runId, status: run.status } });
      }
    }
  });

  // List executions - users see their own, admins see all with optional filter
  app.get('/api/executions', {
    schema: {
      tags: ['runs'],
      summary: 'List executions',
      description: 'List runs with optional filtering, sorting, and pagination. Users see their own runs. Admins can see all runs and filter by userId.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      querystring: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: 'Filter by user ID (admin only)' },
          agentId: { type: 'string', description: 'Filter by agent ID' },
          sessionId: { type: 'string', description: 'Filter by session ID' },
          status: { type: 'string', enum: [...RUN_STATUSES], description: 'Filter by status' },
          triggerType: { type: 'string', enum: [...RUN_TRIGGER_TYPES], description: 'Filter by what started the run' },
          scheduleId: { type: 'string', description: 'Filter by schedule ID (scheduled runs)' },
          startedAfter: { type: 'string', format: 'date-time', description: 'Filter by started date (after)' },
          startedBefore: { type: 'string', format: 'date-time', description: 'Filter by started date (before)' },
          sortBy: { type: 'string', enum: ['startedAt', 'completedAt'], default: 'startedAt' },
          sortOrder: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
          skip: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          includeChildren: { type: 'boolean', default: false, description: 'Return only parent runs with children aggregated' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                runs: { type: 'array', items: runSummarySchema },
                total: { type: 'integer' },
              },
            },
          },
        },
        401: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId: currentUserId, role } = request.user as { userId: string; role: string };
    const query = request.query as {
      userId?: string;
      agentId?: string;
      sessionId?: string;
      status?: RunStatus;
      triggerType?: RunTriggerType;
      scheduleId?: string;
      startedAfter?: string;
      startedBefore?: string;
      sortBy?: 'startedAt' | 'completedAt';
      sortOrder?: 'asc' | 'desc';
      skip?: number;
      limit?: number;
      includeChildren?: boolean;
    };

    // Users can only see their own runs
    // Admins can see all or filter by userId
    const effectiveUserId = role === 'admin' ? query.userId : currentUserId;

    // Get active run IDs from RunManager for real-time status
    const activeRunIds = new Set(container.runManager.getActiveRunIds());

    // Helper to add serviceStatus to runs
    const addServiceStatus = <T extends { id: string }>(runs: T[]): (T & { serviceStatus: 'active' | 'inactive' })[] => {
      return runs.map(run => ({
        ...run,
        serviceStatus: activeRunIds.has(run.id) ? 'active' as const : 'inactive' as const,
      }));
    };

    // Use summary with child IDs when includeChildren is true
    if (query.includeChildren) {
      const result = await runService.listParentsWithChildIdsSummary({
        userId: effectiveUserId,
        agentId: query.agentId,
        sessionId: query.sessionId,
        status: query.status,
        triggerType: query.triggerType,
        scheduleId: query.scheduleId,
        startedAfter: query.startedAfter ? new Date(query.startedAfter) : undefined,
        startedBefore: query.startedBefore ? new Date(query.startedBefore) : undefined,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
        skip: query.skip,
        limit: query.limit,
      });

      return reply.send({
        success: true,
        data: {
          ...result,
          runs: addServiceStatus(result.runs),
        },
      });
    }

    // Use summary query for list view (excludes input, output, nodeStates)
    const result = await runService.listAllSummary({
      userId: effectiveUserId,
      agentId: query.agentId,
      sessionId: query.sessionId,
      status: query.status,
      triggerType: query.triggerType,
      scheduleId: query.scheduleId,
      startedAfter: query.startedAfter ? new Date(query.startedAfter) : undefined,
      startedBefore: query.startedBefore ? new Date(query.startedBefore) : undefined,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
      skip: query.skip,
      limit: query.limit,
    });

    return reply.send({
      success: true,
      data: {
        ...result,
        runs: addServiceStatus(result.runs),
      },
    });
  });

  // Delete runs by ID(s) or agentId(s)
  app.post('/api/runs/delete', {
    schema: {
      tags: ['runs'],
      summary: 'Delete runs',
      description: 'Delete runs by ID(s) or agentId(s). Users can only delete their own runs. Admins can delete any runs. At least one parameter (id or agentId) must be provided.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      body: {
        type: 'object',
        properties: {
          id: { description: 'Run ID(s) to delete' },
          agentId: { description: 'Agent ID(s) - delete all runs for these agents' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                deletedCount: { type: 'integer' },
              },
            },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId, role } = request.user as { userId: string; role: string };
    const body = request.body as {
      id?: string | string[];
      agentId?: string | string[];
    };

    if (!body.id && !body.agentId) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'At least one of id or agentId must be provided',
        },
      });
    }

    const deletedCount = await runService.delete(userId, role, {
      id: body.id,
      agentId: body.agentId,
    });

    return reply.send({
      success: true,
      data: {
        deletedCount,
      },
    });
  });
}
