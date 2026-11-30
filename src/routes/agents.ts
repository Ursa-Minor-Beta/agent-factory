import { FastifyInstance } from 'fastify';
import { AgentService } from '../services/agent.service.js';
import { SessionService } from '../services/session.service.js';
import { RunService } from '../services/run.service.js';
import { SeedService } from '../services/seed.service.js';
import { container } from '../config/container.js';
import { config } from '../config/index.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { NODE_TYPES, type AgentQueryOptions } from '../domain/entities/Agent.js';
import type { AuthenticatedUser } from '../middleware/auth.js';
import { validateWorkflow } from '../engine/graph.js';
import type { ClientToolDefinition, ToolParameters } from '../engine/tools/types.js';
import { AgentExecutionError } from '../utils/errors.js';
import {
  CHAT_AGENT,
  AGENT_BUILDER,
} from '../engine/agents/index.js';
import { openSse } from '../utils/sse.js';
import { isFinalRunEvent, chatOutcome, type RunStreamEvent } from '../services/run-events.service.js';
import * as agentExportService from '../domain/services/agent-export.service.js';
import * as agentImportService from '../domain/services/agent-import.service.js';
import * as githubSyncService from '../domain/services/github-sync.service.js';
import { PROVIDER_TYPES } from '../domain/entities/ProviderConfig.js';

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

const executionErrorSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        runId: { type: 'string' },
      },
    },
  },
};

const nodeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    type: { type: 'string', enum: NODE_TYPES as unknown as string[] },
    data: { type: 'object', additionalProperties: true },
    runAfter: { type: 'array', items: { type: 'string' } },
    disabled: { type: 'boolean' },
  },
};

const editorDataSchema = {
  type: 'object',
  properties: {
    nodePositions: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
        },
      },
    },
  },
  additionalProperties: true,
};

const settingsSchema = {
  type: 'object',
  properties: {
    minimalRunLogging: { type: 'boolean', description: 'Store only statuses in run records (no inputs/outputs/state, errors as "error"); applies to child runs too' },
  },
};

const githubInfoSchema = {
  type: 'object',
  nullable: true,
  description: 'GitHub sync info if linked',
  properties: {
    repository: { type: 'string', description: 'GitHub repository (e.g., "owner/repo")' },
    path: { type: 'string', description: 'GitHub file path' },
    rootId: { type: 'string', nullable: true, description: 'ID of root agent if this is a subagent' },
  },
};

const agentListItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    userId: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    editorData: editorDataSchema,
    settings: settingsSchema,
    workspaceId: { type: 'string', nullable: true },
    workspaceName: { type: 'string', nullable: true },
    systemName: { type: 'string', nullable: true },
    defaultName: { type: 'string', nullable: true },
    github: githubInfoSchema,
    nodesCount: { type: 'integer', nullable: true, description: 'Number of nodes in the agent workflow' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
};

const agentSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    userId: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    nodes: { type: 'array', items: nodeSchema },
    editorData: editorDataSchema,
    settings: settingsSchema,
    workspaceId: { type: 'string', nullable: true },
    workspaceName: { type: 'string', nullable: true },
    systemName: { type: 'string', nullable: true },
    defaultName: { type: 'string', nullable: true },
    github: githubInfoSchema,
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
};

const chatStartBodySchema = {
  type: 'object',
  required: ['input'],
  properties: {
    input: { type: 'object', additionalProperties: true },
    sessionId: { type: 'string' },
    incognito: { type: 'boolean', default: false },
    sessionName: { type: 'string', minLength: 1, maxLength: 200, description: 'Name for the session if a new one is created (ignored when continuing an existing session)' },
    maxParallelNodes: { type: 'integer', minimum: 1, maximum: 20, default: config.engine.defaultParallelNodes, description: 'Max workflow nodes executed in parallel (1 = sequential)' },
    clientTools: {
      type: 'array',
      description: 'Tools executed by the client. Calls arrive as "client-tool-call" SSE events; answer via POST /api/runs/:id/tool-results. Added to the LLM nodes listed in nodeIds, or to every LLM node of this agent if omitted (never to sub-agents).',
      items: {
        type: 'object',
        required: ['name', 'description', 'parameters'],
        properties: {
          name: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
          description: { type: 'string' },
          parameters: { type: 'object', additionalProperties: true },
          nodeIds: { type: 'array', items: { type: 'string' }, description: 'LLM node ids that get this tool. Omit for all LLM nodes' },
        },
      },
    },
  },
};

interface ChatStartBody {
  input: Record<string, unknown>;
  sessionId?: string;
  incognito?: boolean;
  sessionName?: string;
  maxParallelNodes?: number;
  clientTools?: Array<{ name: string; description: string; parameters: ToolParameters; nodeIds?: string[] }>;
}

export async function agentRoutes(app: FastifyInstance) {
  const agentService = new AgentService(
    container.agentRepository,
    container.agentVersionRepository,
    container.sessionRepository,
    container.messageRepository,
    container.agentScheduleRepository,
    container.webhookRepository
  );
  const sessionService = new SessionService(
    container.sessionRepository,
    container.messageRepository,
    container.agentRepository,
    container.runRepository,
    container.runManager,
    container.providerConfigRepository,
    container.userSecretRepository,
    container.userVariableRepository
  );
  const runService = new RunService(
    container.runRepository,
    container.agentRepository,
    container.runManager,
    container.providerConfigRepository,
    container.userSecretRepository,
    container.userVariableRepository
  );

  /**
   * Start a chat turn in a worker; its result (saved session messages) is published to the run's
   * event stream as 'done' / 'error', or 'waiting' when the run pauses on human nodes.
   */
  const startChat = async (userId: string, agentId: string, body: ChatStartBody) => {
    // Force type: client tools can never be turned into builtin/agent tools by the caller
    const clientTools: ClientToolDefinition[] | undefined = body.clientTools?.map((t) => ({
      type: 'client',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      nodeIds: t.nodeIds,
    }));
    const ctx = await sessionService.chatStream(userId, agentId, body.input, {
      sessionId: body.sessionId,
      incognito: body.incognito,
      maxParallelNodes: body.maxParallelNodes,
      title: body.sessionName,
      clientTools,
    });
    container.runEvents.track(ctx.init.runId, ctx.finalize().then(chatOutcome));
    return ctx.init;
  };

  // List agents
  app.get('/api/agents', {
    schema: {
      tags: ['agents'],
      summary: 'List all agents',
      description: 'List agents with optional filtering, sorting, and pagination.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      querystring: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Filter by exact agent ID' },
          name: { type: 'string', description: 'Filter by name (contains, case-insensitive)' },
          description: { type: 'string', description: 'Filter by description (contains, case-insensitive)' },
          workspaceId: { type: 'string', description: 'Filter by workspace ID (null for agents not in any workspace)', nullable: true },
          createdAfter: { type: 'string', format: 'date-time', description: 'Filter by created date (after)' },
          createdBefore: { type: 'string', format: 'date-time', description: 'Filter by created date (before)' },
          sortBy: { type: 'string', enum: ['name', 'createdAt', 'updatedAt'], default: 'updatedAt' },
          sortOrder: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
          skip: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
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
                agents: { type: 'array', items: agentListItemSchema },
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
    const { userId } = request.user as AuthenticatedUser;
    const query = request.query as {
      id?: string;
      name?: string;
      description?: string;
      workspaceId?: string | null;
      createdAfter?: string;
      createdBefore?: string;
      sortBy?: 'name' | 'createdAt' | 'updatedAt';
      sortOrder?: 'asc' | 'desc';
      skip?: number;
      limit?: number;
    };

    const options: AgentQueryOptions = {
      id: query.id,
      name: query.name,
      description: query.description,
      // 'null' = agents not assigned to any workspace (same convention as secrets/variables)
      workspaceId: query.workspaceId === 'null' ? null : query.workspaceId,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
      skip: query.skip,
      limit: query.limit,
      createdAfter: query.createdAfter ? new Date(query.createdAfter) : undefined,
      createdBefore: query.createdBefore ? new Date(query.createdBefore) : undefined,
    };

    const result = await agentService.list(userId, options);

    return reply.send({
      success: true,
      data: result,
    });
  });

  // Create agent
  app.post('/api/agents', {
    schema: {
      tags: ['agents'],
      summary: 'Create a new agent',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      body: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', minLength: 1 },
          description: { type: 'string' },
          nodes: { type: 'array', items: nodeSchema },
          editorData: editorDataSchema,
          settings: settingsSchema,
          workspaceId: { type: 'string', nullable: true },
        },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: agentSchema,
          },
        },
        400: errorSchema,
        401: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const body = request.body as {
      name: string;
      description?: string;
      nodes?: any[];
      editorData?: Record<string, unknown>;
      settings?: { minimalRunLogging?: boolean };
      workspaceId?: string;
    };

    const agent = await agentService.create(userId, body);

    return reply.status(201).send({
      success: true,
      data: agent,
    });
  });

  // Get example agents
  app.get('/api/agents/examples', {
    schema: {
      tags: ['agents'],
      summary: 'Get example agents',
      description: 'Returns a list of example agent configurations that can be used as templates.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string' },
                  nodes: { type: 'array', items: nodeSchema },
                },
              },
            },
          },
        },
        401: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (_request, reply) => {
    return reply.send({
      success: true,
      data: [
        CHAT_AGENT,
        AGENT_BUILDER,
      ],
    });
  });

  // Get agent relation graph across all user agents
  app.get('/api/agents/graph', {
    schema: {
      tags: ['agents'],
      summary: 'Get agent relation graph (agent nodes, agent tools, builtin tools) across all user agents, including referenced system agents',
      response: {
        200: {
          type: 'object',
          properties: {
            nodes: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  workspaceId: { type: 'string', nullable: true },
                  workspaceName: { type: 'string', nullable: true },
                  external: { type: 'boolean' },
                  missing: { type: 'boolean' },
                },
              },
            },
            edges: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  from: { type: 'string' },
                  to: { type: 'string', nullable: true },
                  kind: { type: 'string', enum: ['agent-node', 'agent-tool'] },
                  nodeId: { type: 'string' },
                  toolName: { type: 'string', nullable: true },
                  dynamic: { type: 'boolean' },
                },
              },
            },
            builtins: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  agentId: { type: 'string' },
                  nodeId: { type: 'string' },
                  toolName: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    onRequest: [requireAuth],
  }, async (request, reply) => {
    const { userId } = request.user as AuthenticatedUser;
    const graph = await agentService.getAgentGraph(userId);
    return reply.send(graph);
  });

  // Get agent by ID
  app.get('/api/agents/:id', {
    schema: {
      tags: ['agents'],
      summary: 'Get agent by ID',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: agentSchema,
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

    const agent = await agentService.getById(userId, id);

    return reply.send({
      success: true,
      data: agent,
    });
  });

  // Export agent with dependencies
  app.get('/api/agents/:id/export', {
    schema: {
      tags: ['agents'],
      summary: 'Export agent with dependencies',
      description: 'Export an agent with all its dependencies (nested agents, collections, required secrets/providers) as a JSON package.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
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
                version: { type: 'string' },
                exportedAt: { type: 'string', format: 'date-time' },
                workspace: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    description: { type: 'string' },
                  },
                },
                agent: {
                  type: 'object',
                  properties: {
                    refId: { type: 'string' },
                    name: { type: 'string' },
                    description: { type: 'string' },
                    nodes: { type: 'array', items: nodeSchema },
                    editorData: editorDataSchema,
                  },
                },
                dependencies: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      refId: { type: 'string' },
                      name: { type: 'string' },
                      description: { type: 'string' },
                      nodes: { type: 'array', items: nodeSchema },
                      editorData: editorDataSchema,
                    },
                  },
                },
                collections: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      schema: {
                        type: 'object',
                        nullable: true,
                        properties: {
                          description: { type: 'string', nullable: true },
                          fields: { type: 'array' },
                        },
                      },
                    },
                  },
                },
                secrets: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      description: { type: 'string' },
                    },
                  },
                },
                variables: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                    },
                  },
                },
                providers: {
                  type: 'array',
                  items: { type: 'string', enum: PROVIDER_TYPES as unknown as string[] },
                },
              },
            },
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

    const exportData = await agentExportService.exportAgent(id, userId, {
      agentRepo: container.agentRepository,
      workspaceRepo: container.workspaceRepository,
      memorySchemaRepo: container.memorySchemaRepository,
    });

    return reply.send({
      success: true,
      data: exportData,
    });
  });

  // Import agent with dependencies
  app.post('/api/agents/import', {
    schema: {
      tags: ['agents'],
      summary: 'Import agent with dependencies',
      description: 'Import an agent from an export package. Creates new workspace or imports into existing one.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      body: {
        type: 'object',
        required: ['package'],
        properties: {
          package: {
            type: 'object',
            description: 'The agent export package (from /export endpoint)',
          },
          workspaceId: {
            type: 'string',
            description: 'Import into existing workspace (if not provided, creates new workspace)',
          },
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
                workspaceId: { type: 'string' },
                workspaceName: { type: 'string' },
                agentId: { type: 'string' },
                agentIdMap: {
                  type: 'object',
                  additionalProperties: { type: 'string' },
                  description: 'Map of refIds to new IDs',
                },
                warnings: {
                  type: 'object',
                  properties: {
                    missingSecrets: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Secret names that need to be configured',
                    },
                    missingVariables: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'User variable names that need to be configured',
                    },
                    missingProviders: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Provider types that need to be configured',
                    },
                    missingCollections: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          schema: {
                            type: 'object',
                            nullable: true,
                            properties: {
                              description: { type: 'string', nullable: true },
                              fields: { type: 'array' },
                            },
                          },
                        },
                      },
                      description: 'Collections that need to be created (with schema)',
                    },
                  },
                },
              },
            },
          },
        },
        400: errorSchema,
        401: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const body = request.body as {
      package: unknown;
      workspaceId?: string;
    };

    const result = await agentImportService.importAgent(
      body.package,
      userId,
      {
        agentRepo: container.agentRepository,
        workspaceRepo: container.workspaceRepository,
      },
      { workspaceId: body.workspaceId }
    );

    return reply.send({
      success: true,
      data: result,
    });
  });

  // Update agent
  app.put('/api/agents/:id', {
    schema: {
      tags: ['agents'],
      summary: 'Update agent',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      body: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          description: { type: 'string' },
          nodes: { type: 'array', items: nodeSchema },
          editorData: editorDataSchema,
          settings: settingsSchema,
          workspaceId: { type: 'string', nullable: true },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: agentSchema,
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      description?: string;
      nodes?: any[];
      editorData?: Record<string, unknown>;
      settings?: { minimalRunLogging?: boolean };
      workspaceId?: string | null;
    };

    const agent = await agentService.update(userId, id, body);

    // Mark GitHub sync as local_ahead if linked
    await githubSyncService.markAgentAsLocalAhead(userId, id, {
      gitHubSyncRepo: container.gitHubSyncRepository,
    });

    return reply.send({
      success: true,
      data: agent,
    });
  });

  // List agent versions
  app.get('/api/agents/:id/versions', {
    schema: {
      tags: ['agents'],
      summary: 'List agent versions',
      description: 'Get historical snapshots of an agent.',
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
          skip: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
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
                versions: {
                  type: 'array',
                  items: {
                    ...agentSchema,
                    properties: {
                      ...agentSchema.properties,
                      agentIdRef: { type: 'string' },
                    },
                  },
                },
                total: { type: 'integer' },
              },
            },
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
    const { skip, limit } = request.query as { skip?: number; limit?: number };

    const result = await agentService.listVersions(userId, id, { skip, limit });

    return reply.send({
      success: true,
      data: result,
    });
  });

  // Get specific agent version
  app.get('/api/agents/:id/versions/:versionId', {
    schema: {
      tags: ['agents'],
      summary: 'Get agent version',
      description: 'Get a specific historical snapshot of an agent.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          versionId: { type: 'string' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              ...agentSchema,
              properties: {
                ...agentSchema.properties,
                agentIdRef: { type: 'string' },
              },
            },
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
    const { versionId } = request.params as { id: string; versionId: string };

    const version = await agentService.getVersionById(userId, versionId);

    return reply.send({
      success: true,
      data: version,
    });
  });

  // Restore agent version
  app.post('/api/agents/:id/versions/:versionId/restore', {
    schema: {
      tags: ['agents'],
      summary: 'Restore agent version',
      description: 'Restore an agent to a previous version. Creates a snapshot of the current state before restoring.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          versionId: { type: 'string' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: agentSchema,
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
    const { id, versionId } = request.params as { id: string; versionId: string };

    const agent = await agentService.restoreVersion(userId, versionId);

    // Mark GitHub sync as local_ahead if linked
    await githubSyncService.markAgentAsLocalAhead(userId, id, {
      gitHubSyncRepo: container.gitHubSyncRepository,
    });

    return reply.send({
      success: true,
      data: agent,
    });
  });

  // Validate agent workflow
  app.post('/api/agents/:id/validate', {
    schema: {
      tags: ['agents'],
      summary: 'Validate agent workflow',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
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
                valid: { type: 'boolean' },
                errors: { type: 'array', items: { type: 'string' } },
              },
            },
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

    const agent = await agentService.getById(userId, id);
    const validation = validateWorkflow(agent.nodes);

    return reply.send({
      success: true,
      data: validation,
    });
  });

  // Delete agent and all its sessions/messages
  app.delete('/api/agents/:id', {
    schema: {
      tags: ['agents'],
      summary: 'Delete agent',
      description: 'Deletes the agent and all associated conversation sessions and messages.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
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

    await agentService.delete(userId, id);

    // Unlink from GitHub if linked (cleanup orphaned sync record)
    const sync = await container.gitHubSyncRepository.findByEntity(userId, 'agent', id);
    if (sync) {
      await container.gitHubSyncRepository.delete({ id: sync.id });
    }

    return reply.send({
      success: true,
      message: 'Agent deleted',
    });
  });

  // Chat with agent (conversational mode)
  app.post('/api/agents/:id/chat', {
    schema: {
      tags: ['agents'],
      summary: 'Chat with agent',
      description: 'Send input to an agent and get a response. Input object must match agent schema. Auto-creates a session if not provided.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      body: {
        type: 'object',
        required: ['input'],
        properties: {
          input: { type: 'object', additionalProperties: true, description: 'Input object matching agent schema (e.g., { "message": "hello" } or { "text": "hello", "count": 3 })' },
          sessionId: { type: 'string', description: 'Continue an existing session (or incognito_* for incognito sessions)' },
          incognito: { type: 'boolean', default: false, description: 'Start incognito session (messages stored in memory, not persisted)' },
          sessionName: { type: 'string', minLength: 1, maxLength: 200, description: 'Name for the session if a new one is created (ignored when continuing an existing session)' },
          maxParallelNodes: { type: 'integer', minimum: 1, maximum: 20, default: config.engine.defaultParallelNodes, description: 'Max workflow nodes executed in parallel (1 = sequential)' },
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
                sessionId: { type: 'string', nullable: true },
                response: { type: 'string' },
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      mimeType: { type: 'string' },
                      data: { type: 'string' },
                      field: { type: 'string' },
                    },
                  },
                  description: 'Extracted files from response',
                },
                runId: { type: 'string' },
                isNewSession: { type: 'boolean' },
                cancelled: { type: 'boolean', description: 'True if the request was cancelled' },
                waiting: {
                  type: 'array',
                  description: 'Run paused on human nodes - answer via POST /api/runs/:runId/human-input/:requestId (requestId = waiting[].id)',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      runId: { type: 'string' },
                      nodeId: { type: 'string' },
                      path: { type: 'array', items: { type: 'string' } },
                      prompt: { type: 'string' },
                      choices: { type: 'array', items: { type: 'string' } },
                      requestedAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              },
            },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        500: executionErrorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: agentId } = request.params as { id: string };
    const { input, sessionId, incognito, maxParallelNodes, sessionName } = request.body as {
      input: Record<string, unknown>;
      sessionId?: string;
      incognito?: boolean;
      sessionName?: string;
      maxParallelNodes?: number;
    };

    try {
      const result = await sessionService.chat(userId, agentId, input, {
        sessionId,
        incognito,
        maxParallelNodes,
        title: sessionName,
      });

      return reply.send({
        success: true,
        data: result,
      });
    }
    catch (error) {
      if (error instanceof AgentExecutionError) {
        return reply.status(500).send({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            runId: error.runId,
          },
        });
      }
      throw error;
    }
  });

  // Chat with agent (SSE streaming mode)
  // Start a chat turn without waiting: follow it via GET /api/runs/:runId/events
  app.post('/api/agents/:id/chat/start', {
    schema: {
      tags: ['agents'],
      summary: 'Start chat turn',
      description: 'Start a chat turn and return its runId immediately. Follow progress via GET /api/runs/:runId/events (SSE); the stream ends with "done"/"error", or reports "waiting" when the run pauses on human nodes and continues on the same runId once they are answered.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      body: chatStartBodySchema,
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                runId: { type: 'string' },
                sessionId: { type: 'string', nullable: true },
                isNewSession: { type: 'boolean' },
              },
            },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: agentId } = request.params as { id: string };
    const init = await startChat(userId, agentId, request.body as ChatStartBody);
    return reply.send({ success: true, data: init });
  });

  // Legacy: start + stream in one request (same events as /chat/start + GET /api/runs/:id/events)
  app.post('/api/agents/:id/chat/stream', {
    schema: {
      tags: ['agents'],
      summary: 'Chat with agent (streaming)',
      description: 'Start a chat turn and stream its events via SSE in the same response ("init" first). A pause on human nodes ends this stream with "done" carrying `waiting`. Prefer POST /chat/start + GET /api/runs/:runId/events, which can reconnect and follows the run across pauses.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      },
      body: chatStartBodySchema,
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { id: agentId } = request.params as { id: string };
    const body = request.body as ChatStartBody;

    let runId: string | undefined;
    let unsubscribe = () => {};
    const sse = openSse(request, reply, () => {
      unsubscribe();
      // Nobody can answer client tool calls anymore - stop the run instead of waiting for timeouts
      if (runId && body.clientTools?.length && container.runManager.isRunActive(runId)) {
        container.runManager.cancelRun(runId).catch(() => {});
      }
    });

    try {
      const init = await startChat(userId, agentId, body);
      runId = init.runId;
      sse.send('init', init);

      const forward = (e: RunStreamEvent) => {
        // This stream ends at a pause - the result (with `waiting`) is sent as 'done'
        const event = e.event === 'waiting' ? 'done' : e.event;
        sse.send(event, e.data);
        if (isFinalRunEvent(event)) sse.end();
      };
      const subscription = container.runEvents.subscribe(runId, 0, forward);
      unsubscribe = subscription.unsubscribe;
      subscription.replay.forEach(forward);
    }
    catch (error) {
      const err = error as Error & { code?: string; runId?: string };
      sse.send('error', {
        code: err.code ?? 'INTERNAL_ERROR',
        message: err.message,
        runId: err.runId,
      });
      sse.end();
    }
  });

  // Cancel a chat/run
  app.post('/api/agents/:id/cancel', {
    schema: {
      tags: ['agents'],
      summary: 'Cancel a running chat/execution',
      description: 'Cancel a pending or running execution. Returns the updated run status.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Agent ID' },
        },
      },
      body: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'The run ID to cancel' },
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
                cancelled: { type: 'boolean' },
                cancelledChildRunIds: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
      },
    },
    preHandler: requireAuth,
  }, async (request, reply) => {
    const { userId } = request.user as { userId: string };
    const { runId } = request.body as { runId: string };

    try {
      const { run, cancelledChildRunIds } = await runService.cancel(userId, runId);

      return reply.send({
        success: true,
        data: {
          cancelled: true,
          cancelledChildRunIds,
        },
      });
    }
    catch (error) {
      if (error instanceof Error && error.message.includes('Cannot cancel')) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'CANNOT_CANCEL',
            message: error.message,
          },
        });
      }
      throw error;
    }
  });

  // Reseed/update system agents (admin only)
  app.post('/api/agents/system/reseed', {
    schema: {
      tags: ['agents'],
      summary: 'Reseed system agents',
      description: 'Update all built-in system agents with the latest definitions from code. Admin only.',
      security: [{ bearerAuth: [] }, { apiKey: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                updated: { type: 'array', items: { type: 'string' } },
                created: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
        401: errorSchema,
        403: errorSchema,
      },
    },
    preHandler: requireAdmin,
  }, async (request, reply) => {
    const seedService = new SeedService(
      container.userRepository,
      container.agentRepository
    );
    const result = await seedService.updateSystemAgents();

    return reply.send({
      success: true,
      data: result,
    });
  });
}
