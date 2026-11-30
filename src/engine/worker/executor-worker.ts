/**
 * Worker process entry point for executing agent runs.
 * This file runs in a separate child process, isolated from the main server.
 */
import mongoose from 'mongoose';
import type { ParentMessage, WorkerMessage, WorkerExecutionConfig } from './messages.js';
import { WorkflowExecutor, type WorkflowRunOptions } from '../executor.js';
import type { ClientToolCall } from '../nodes/base.js';
import { config as appConfig } from '../../config/index.js';
import { MongoRunRepository } from '../../infrastructure/database/mongodb/repositories/MongoRunRepository.js';
import { MongoFileRepository } from '../../infrastructure/database/mongodb/repositories/MongoFileRepository.js';
import { MongoAgentRepository } from '../../infrastructure/database/mongodb/repositories/MongoAgentRepository.js';
import { MongoMessageRepository } from '../../infrastructure/database/mongodb/repositories/MongoMessageRepository.js';
import { MongoSessionRepository } from '../../infrastructure/database/mongodb/repositories/MongoSessionRepository.js';
import { MongoMemorySchemaRepository } from '../../infrastructure/database/mongodb/repositories/MongoMemorySchemaRepository.js';
import { MongoMemoryStoreRepository } from '../../infrastructure/database/mongodb/repositories/MongoMemoryStoreRepository.js';
import { MongoUserSecretRepository } from '../../infrastructure/database/mongodb/repositories/MongoUserSecretRepository.js';
import { MongoUserVariableRepository } from '../../infrastructure/database/mongodb/repositories/MongoUserVariableRepository.js';
import { MongoAgentScheduleRepository } from '../../infrastructure/database/mongodb/repositories/MongoAgentScheduleRepository.js';
import { MongoWebhookRepository } from '../../infrastructure/database/mongodb/repositories/MongoWebhookRepository.js';
import { UserSecretService } from '../../services/user-secret.service.js';
import { AgentScheduleService } from '../../services/agent-schedule.service.js';
import { WebhookService } from '../../services/webhook.service.js';
import { UserVariableService } from '../../services/user-variable.service.js';

let shouldStop = false;

/** Client tool calls waiting for a result from the parent (UI), keyed by toolCallId */
const pendingClientToolCalls = new Map<string, { resolve: (result: unknown) => void; timer: NodeJS.Timeout }>();

/**
 * Ask the client to execute a tool and wait for its result (or time out)
 */
function requestClientTool(call: ClientToolCall): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingClientToolCalls.delete(call.toolCallId);
      resolve({ error: `Client did not respond to tool "${call.name}" within ${appConfig.llm.clientToolTimeoutMs}ms` });
    }, appConfig.llm.clientToolTimeoutMs);

    pendingClientToolCalls.set(call.toolCallId, { resolve, timer });
    sendMessage({ type: 'client-tool-call', call });
  });
}

function resolveClientToolCall(toolCallId: string, result: unknown): void {
  const pending = pendingClientToolCalls.get(toolCallId);
  if (!pending) return; // Late or duplicate result
  clearTimeout(pending.timer);
  pendingClientToolCalls.delete(toolCallId);
  pending.resolve(result);
}

/**
 * Send message to parent process
 */
function sendMessage(msg: WorkerMessage): void {
  if (process.send) {
    process.send(msg);
  }
}

/**
 * Connect to MongoDB with the provided URI
 */
async function connectDatabase(uri: string): Promise<void> {
  await mongoose.connect(uri);
}

/**
 * Disconnect from MongoDB
 */
async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
}

/**
 * Execute the workflow
 */
async function executeRun(config: WorkerExecutionConfig): Promise<void> {
  try {
    // Connect to database
    await connectDatabase(config.mongoUri);

    // Create repositories
    const runRepo = new MongoRunRepository();
    const fileRepo = new MongoFileRepository();
    const agentRepo = new MongoAgentRepository();
    const messageRepo = new MongoMessageRepository();
    const sessionRepo = new MongoSessionRepository();
    const memorySchemaRepo = new MongoMemorySchemaRepository();
    const memoryStoreRepo = new MongoMemoryStoreRepository();
    const userSecretService = new UserSecretService(new MongoUserSecretRepository());
    const userVariableService = new UserVariableService(new MongoUserVariableRepository());
    // The schedule runner lives in the main process and picks up changes on its next poll
    const scheduleService = new AgentScheduleService(new MongoAgentScheduleRepository(), agentRepo, sessionRepo);
    const webhookService = new WebhookService(
      new MongoWebhookRepository(),
      agentRepo,
      null,
      new MongoUserSecretRepository(),
      new MongoUserVariableRepository()
    );

    const executor = new WorkflowExecutor(runRepo, fileRepo);
    sendMessage({ type: 'started' });

    const { sessionContext } = config;
    const options: WorkflowRunOptions = {
      providers: config.providers,
      agentRepo,
      runRepo,
      messageRepo,
      memorySchemaRepo,
      memoryStoreRepo,
      scheduleService,
      webhookService,
      fileRepo,
      userId: config.userId,
      resolvedSecrets: config.resolvedSecrets,
      resolvedVariables: config.resolvedVariables,
      // The services resolved secrets/variables for the agent's workspace (workspace-scoped takes precedence)
      scopeWorkspaceId: config.agent.workspaceId,
      // Sub-agents in another workspace get that workspace's secrets/variables
      resolveScope: async (userId, workspaceId) => ({
        secrets: await userSecretService.buildSecretsMap(userId, workspaceId),
        variables: await userVariableService.buildVariablesMap(userId, workspaceId),
      }),
      sessionId: sessionContext?.sessionId,
      messages: sessionContext?.messages,
      sessionNotes: sessionContext?.notes,
      maxNotesLength: sessionContext?.maxNotesLength,
      onSessionNotesUpdate: sessionContext
        ? async (notes) => {
          // Persist to database (skip for incognito sessions)
          if (!sessionContext.sessionId.startsWith('incognito_')) {
            await sessionRepo.update(sessionContext.sessionId, { notes });
          }
        }
        : undefined,
      onSubAgentNodeEvent: (event) => sendMessage({ type: 'subagent-node', event }),
      onToolCallEvent: (event) => sendMessage({ type: 'tool-call', event }),
      callbacks: {
        onNodeStarted: (nodeId, nodeType) => sendMessage({ type: 'node-started', nodeId, nodeType }),
        onNodeCompleted: (nodeId, nodeType, state) => sendMessage({ type: 'node-completed', nodeId, nodeType, state }),
        onNodeFailed: (nodeId, nodeType, error) => sendMessage({ type: 'node-failed', nodeId, nodeType, error }),
        onNodeSkipped: (nodeId, nodeType) => sendMessage({ type: 'node-skipped', nodeId, nodeType }),
      },
      // Cooperative stop for the whole run, sub-agents included (the parent also kills the process)
      shouldStop: () => shouldStop,
      maxParallelNodes: config.maxParallelNodes,
      clientTools: config.clientTools,
      requestClientTool: config.clientTools?.length ? requestClientTool : undefined,
      humanResponses: config.resume?.humanResponses,
    };

    // Execute workflow (or continue it from the checkpoint of a waiting run)
    const result = config.resume
      ? await executor.resume(config.runId, config.resume.checkpoint, options)
      : await executor.run(config.runId, config.agent, config.input, config.userId, options);

    if (shouldStop || result.status === 'cancelled') {
      sendMessage({ type: 'cancelled' });
    }
    else if (result.status === 'waiting') {
      sendMessage({ type: 'waiting', waitingFor: result.waitingFor ?? [] });
    }
    else if (result.status === 'completed') {
      sendMessage({ type: 'completed', output: result.output, files: result.files });
    }
    else {
      sendMessage({ type: 'failed', error: result.error ?? 'Unknown error' });
    }
  }
  catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    sendMessage({ type: 'failed', error: errorMessage });
  }
  finally {
    await disconnectDatabase();
    process.exit(0);
  }
}

/**
 * Handle messages from parent process
 */
process.on('message', (msg: ParentMessage) => {
  switch (msg.type) {
  case 'start':
    executeRun(msg.config);
    break;

  case 'cancel':
    shouldStop = true;
    break;

  case 'client-tool-result':
    resolveClientToolCall(msg.toolCallId, msg.result);
    break;
  }
});

/**
 * Handle graceful shutdown signals
 */
process.on('SIGTERM', () => {
  shouldStop = true;
});

process.on('SIGINT', () => {
  shouldStop = true;
});

/**
 * Handle uncaught errors
 */
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception in worker:', error);
  sendMessage({ type: 'failed', error: `Uncaught exception: ${error.message}` });
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection in worker:', reason);
  const errorMessage = reason instanceof Error ? reason.message : String(reason);
  sendMessage({ type: 'failed', error: `Unhandled rejection: ${errorMessage}` });
  process.exit(1);
});
