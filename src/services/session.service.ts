import crypto from 'crypto';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import type { ISessionRepository } from '../domain/interfaces/repositories/ISessionRepository.js';
import type { IMessageRepository } from '../domain/interfaces/repositories/IMessageRepository.js';
import type { IAgentRepository } from '../domain/interfaces/repositories/IAgentRepository.js';
import type { IProviderConfigRepository } from '../domain/interfaces/repositories/IProviderConfigRepository.js';
import type { IRunRepository } from '../domain/interfaces/repositories/IRunRepository.js';
import type { IUserSecretRepository } from '../domain/interfaces/repositories/IUserSecretRepository.js';
import type { IUserVariableRepository } from '../domain/interfaces/repositories/IUserVariableRepository.js';
import type { Session, SessionStatus } from '../domain/entities/Session.js';
import type { Agent } from '../domain/entities/Agent.js';
import type { Message, ToolCall, CreateMessageDTO } from '../domain/entities/Message.js';
import type { Run, RunTrigger, HumanInputRequest } from '../domain/entities/Run.js';
import type { ExecutedToolCall } from '../engine/nodes/llm/types.js';
import { resolveRunOutput } from '../utils/node-ref.js';
import type { ProviderConfig } from '../engine/nodes/base.js';
import { withCompletionResult, type RunManager } from '../engine/worker/index.js';
import { runRepoForAgent } from '../engine/minimal-run-repository.js';
import type { ClientToolDefinition } from '../engine/tools/types.js';
import { ProviderConfigService } from './provider-config.service.js';
import { UserSecretService } from './user-secret.service.js';
import { UserVariableService } from './user-variable.service.js';
import { NotFoundError, ForbiddenError, AgentExecutionError } from '../utils/errors.js';

const CANCELLED_RUN_MESSAGE = 'previous turn was stopped by the user';

// Content of a 'waiting' message: the human node prompts (content is required)
const waitingContent = (waiting: HumanInputRequest[]): string =>
  waiting.map((r) => r.prompt).join('\n\n') || 'Waiting for human input';

/**
 * Result of session initialization
 */
interface SessionSetupResult {
  session: Session | null;
  incognitoSession: IncognitoSession | null;
  effectiveSessionId: string | null;
  isNewSession: boolean;
  messagesHistory: ChatMessage[];
  /** LLM-managed notes/scratchpad for this session */
  sessionNotes: string | null;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ExtractedFile {
  mimeType: string;
  data: string;
  field?: string;
}

export interface ChatOptions {
  sessionId?: string;
  incognito?: boolean;
  /**
   * With incognito: skip the in-memory session entirely (no history, no notes, nothing retained).
   * Used for one-shot background runs (e.g. schedules).
   */
  ephemeral?: boolean;
  /** Title for a newly created persisted session (skips LLM title generation) */
  title?: string;
  /** What started the run (default: { triggerType: 'chat' }) */
  triggeredBy?: RunTrigger;
  /** Max length for session notes (default: 8000) */
  maxNotesLength?: number;
  /** Max workflow nodes executed in parallel (default: ENGINE_DEFAULT_PARALLEL_NODES) */
  maxParallelNodes?: number;
  /** Tools executed by the client (UI) - streaming only */
  clientTools?: ClientToolDefinition[];
}

export interface ChatResult {
  sessionId: string | null;
  response: string;
  files: ExtractedFile[];
  runId: string;
  isNewSession: boolean;
  cancelled?: boolean;
  /** Run paused on human nodes - answer them via POST /api/runs/:runId/human-input/:nodeId */
  waiting?: HumanInputRequest[];
}

export interface ChatStreamInit {
  runId: string;
  sessionId: string | null;
  isNewSession: boolean;
}

export interface ChatStreamContext {
  init: ChatStreamInit;
  /** Call when run completes to finalize session (save messages, etc) */
  finalize: () => Promise<ChatResult>;
}

interface IncognitoSession {
  userId: string;
  agentId: string;
  messages: ChatMessage[];
  /** LLM-managed notes/scratchpad - persists during session lifetime */
  notes: string | null;
  createdAt: number;
  lastAccessedAt: number;
}

// In-memory store for incognito sessions
const incognitoSessions = new Map<string, IncognitoSession>();

// TTL for incognito sessions (1 hour)
const INCOGNITO_SESSION_TTL_MS = 60 * 60 * 1000;

// Cleanup interval (every 5 minutes)
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

// Start cleanup timer
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, session] of incognitoSessions.entries()) {
    if (now - session.lastAccessedAt > INCOGNITO_SESSION_TTL_MS) {
      incognitoSessions.delete(sessionId);
    }
  }
}, CLEANUP_INTERVAL_MS);

export class SessionService {
  private providerConfigService: ProviderConfigService;
  private userSecretService: UserSecretService;
  private userVariableService: UserVariableService;

  constructor(
    private sessionRepo: ISessionRepository,
    private messageRepo: IMessageRepository,
    private agentRepo: IAgentRepository,
    private runRepo: IRunRepository,
    private runManager: RunManager,
    providerConfigRepo: IProviderConfigRepository,
    userSecretRepo: IUserSecretRepository,
    userVariableRepo: IUserVariableRepository
  ) {
    this.providerConfigService = new ProviderConfigService(providerConfigRepo);
    this.userSecretService = new UserSecretService(userSecretRepo);
    this.userVariableService = new UserVariableService(userVariableRepo);
  }

  /**
   * Chat with an agent - auto-creates session if not provided
   */
  async chat(
    userId: string,
    agentId: string,
    input: Record<string, unknown>,
    options: ChatOptions = {}
  ): Promise<ChatResult> {
    const agent = await this.agentRepo.findById(agentId);
    if (!agent) {
      throw new NotFoundError('Agent');
    }
    if (agent.userId !== userId && !agent.systemName) {
      throw new ForbiddenError('Access denied');
    }

    const inputContent = JSON.stringify(input);
    // Get workspace-scoped provider configs (agent's workspace takes precedence over global)
    const providers = await this.providerConfigService.buildExecutionConfig(userId, agent.workspaceId);

    // Initialize session (handles incognito and persisted)
    const {
      session,
      incognitoSession,
      effectiveSessionId,
      isNewSession,
      messagesHistory,
      sessionNotes,
    } = await this.initChatSession(userId, agent, inputContent, options, providers);

    // Save user message
    await this.saveUserMessage(session, incognitoSession, inputContent);

    // Pre-resolve all user secrets for {{secret:KEY}} interpolation (agent's workspace takes precedence)
    const resolvedSecrets = await this.userSecretService.buildSecretsMap(userId, agent.workspaceId);
    const resolvedVariables = await this.userVariableService.buildVariablesMap(userId, agent.workspaceId);

    // Create run record
    let run = await runRepoForAgent(agent, this.runRepo).create({
      agentId: agent.id,
      userId,
      input,
      triggeredBy: options.triggeredBy ?? { triggerType: 'chat', sessionId: session?.id },
      sessionId: effectiveSessionId ?? undefined,
    });
    run = (await this.runRepo.updateStatus(run.id, 'running'))!;

    // Build session context for worker
    const sessionContext = effectiveSessionId
      ? {
        sessionId: effectiveSessionId,
        messages: messagesHistory,
        notes: sessionNotes ?? undefined,
        maxNotesLength: options.maxNotesLength,
      }
      : undefined;

    // Execute in worker and wait for completion
    const result = await this.runManager.executeAndWait(run.id, {
      agent,
      input,
      userId,
      providers,
      resolvedSecrets,
      resolvedVariables,
      sessionContext,
      maxParallelNodes: options.maxParallelNodes,
    });

    // Fetch final run state from DB
    const storedRun = await this.runRepo.findById(run.id);
    if (!storedRun) {
      throw new Error('Run not found after execution');
    }
    const finalRun = withCompletionResult(storedRun, result);

    // Check if run failed and return error with runId for debugging
    if (result.status === 'failed' || finalRun.status === 'failed') {
      const errorMessage = finalRun.error ?? result.error ?? 'Agent execution failed';
      await this.saveFailedRunMessage(session, incognitoSession, finalRun, errorMessage);
      throw new AgentExecutionError(errorMessage, run.id);
    }

    // Check if run was cancelled - return cancelled response instead of error
    if (result.status === 'cancelled' || finalRun.status === 'cancelled') {
      await this.saveCancelledRunMessage(session, incognitoSession, run.id, result.toolCalls);
      return {
        sessionId: effectiveSessionId,
        response: '',
        files: [],
        runId: run.id,
        isNewSession,
        cancelled: true,
      };
    }

    // Paused on human nodes - the reply is saved when the resumed run finishes
    if (result.status === 'waiting') {
      return this.waitingResult(session, effectiveSessionId, run.id, isNewSession, result.waitingFor);
    }

    // Resolve nodeRef references to actual values, then extract text response
    const resolvedOutput = resolveRunOutput(finalRun);
    const responseText = this.extractTextResponse(resolvedOutput);

    // Files are already saved by executor - use refs from run
    const fileRefs = finalRun.files ?? [];

    // Add assistant message to incognito session memory (text only, no large files)
    if (incognitoSession) {
      incognitoSession.messages.push({ role: 'assistant', content: responseText });
    }

    // Save assistant message to DB if persisted session
    if (session) {
      await this.messageRepo.create({
        sessionId: session.id,
        runId: run.id,
        role: 'assistant',
        content: responseText,
        toolCalls: this.collectToolCalls(finalRun),
        files: fileRefs.length > 0 ? fileRefs : undefined,
        status: 'completed',
      });
    }

    // Convert file refs to ExtractedFile format for API response
    const files: ExtractedFile[] = fileRefs.map((ref) => {
      const parts = ref.split(':');
      return {
        mimeType: 'application/octet-stream', // Will be resolved when fetching
        data: '', // Data is in DB, not returned here
        field: parts[2] ?? 'file',
      };
    });

    return {
      sessionId: effectiveSessionId,
      response: responseText,
      files,
      runId: run.id,
      isNewSession,
    };
  }

  /**
   * Start a chat session with streaming support.
   * Returns immediately with runId so client can cancel.
   * finalize() waits for the run (or its pause on human nodes), saves messages and returns the result.
   */
  async chatStream(
    userId: string,
    agentId: string,
    input: Record<string, unknown>,
    options: ChatOptions = {}
  ): Promise<ChatStreamContext> {
    const agent = await this.agentRepo.findById(agentId);
    if (!agent) {
      throw new NotFoundError('Agent');
    }
    if (agent.userId !== userId && !agent.systemName) {
      throw new ForbiddenError('Access denied');
    }

    const inputContent = JSON.stringify(input);
    // Get workspace-scoped provider configs (agent's workspace takes precedence over global)
    const providers = await this.providerConfigService.buildExecutionConfig(userId, agent.workspaceId);

    // Initialize session (handles incognito and persisted)
    const {
      session,
      incognitoSession,
      effectiveSessionId,
      isNewSession,
      messagesHistory,
      sessionNotes,
    } = await this.initChatSession(userId, agent, inputContent, options, providers);

    // Save user message
    await this.saveUserMessage(session, incognitoSession, inputContent);

    // Create and start run (don't wait, use workspace-scoped secrets)
    const resolvedSecrets = await this.userSecretService.buildSecretsMap(userId, agent.workspaceId);
    const resolvedVariables = await this.userVariableService.buildVariablesMap(userId, agent.workspaceId);
    let run = await runRepoForAgent(agent, this.runRepo).create({
      agentId: agent.id,
      userId,
      input,
      triggeredBy: options.triggeredBy ?? { triggerType: 'chat', sessionId: session?.id },
      sessionId: effectiveSessionId ?? undefined,
    });
    run = (await this.runRepo.updateStatus(run.id, 'running'))!;

    const sessionContext = effectiveSessionId
      ? { sessionId: effectiveSessionId, messages: messagesHistory, notes: sessionNotes ?? undefined, maxNotesLength: options.maxNotesLength }
      : undefined;

    // Subscribe before starting - minimal run logging returns output only via the completion result
    const completion = this.runManager.waitForCompletion(run.id);

    // Start execution (non-blocking)
    this.runManager.startRun(run.id, {
      agent,
      input,
      userId,
      providers,
      resolvedSecrets,
      resolvedVariables,
      sessionContext,
      maxParallelNodes: options.maxParallelNodes,
      clientTools: options.clientTools,
    });

    // Return context with finalize function
    return {
      init: {
        runId: run.id,
        sessionId: effectiveSessionId,
        isNewSession,
      },
      finalize: async (): Promise<ChatResult> => {
        // Wait first - finalize() may be called right after the run starts
        const completionResult = await completion;
        const storedRun = await this.runRepo.findById(run.id);
        if (!storedRun) {
          throw new Error('Run not found');
        }
        const finalRun = withCompletionResult(storedRun, completionResult);

        // Handle cancelled
        if (completionResult.status === 'cancelled' || finalRun.status === 'cancelled') {
          await this.saveCancelledRunMessage(session, incognitoSession, run.id, completionResult.toolCalls);
          return {
            sessionId: effectiveSessionId,
            response: '',
            files: [],
            runId: run.id,
            isNewSession,
            cancelled: true,
          };
        }

        // Handle failed
        if (completionResult.status === 'failed' || finalRun.status === 'failed') {
          const errorMessage = finalRun.error ?? completionResult.error ?? 'Agent execution failed';
          await this.saveFailedRunMessage(session, incognitoSession, finalRun, errorMessage);
          throw new AgentExecutionError(errorMessage, run.id);
        }

        // Paused on human nodes - the reply is saved when the resumed run finishes
        if (completionResult.status === 'waiting') {
          return this.waitingResult(session, effectiveSessionId, run.id, isNewSession, completionResult.waitingFor);
        }

        // Get response
        const resolvedOutput = resolveRunOutput(finalRun);
        const responseText = this.extractTextResponse(resolvedOutput);
        const fileRefs = finalRun.files ?? [];

        // Save assistant message
        if (incognitoSession) {
          incognitoSession.messages.push({ role: 'assistant', content: responseText });
        }
        if (session) {
          await this.messageRepo.create({
            sessionId: session.id,
            runId: run.id,
            role: 'assistant',
            content: responseText,
            toolCalls: this.collectToolCalls(finalRun),
            files: fileRefs.length > 0 ? fileRefs : undefined,
            status: 'completed',
          });
        }

        const files: ExtractedFile[] = fileRefs.map((ref) => {
          const parts = ref.split(':');
          return {
            mimeType: 'application/octet-stream',
            data: '',
            field: parts[2] ?? 'file',
          };
        });

        return {
          sessionId: effectiveSessionId,
          response: responseText,
          files,
          runId: run.id,
          isNewSession,
        };
      },
    };
  }

  async getById(userId: string, sessionId: string): Promise<Session> {
    const session = await this.sessionRepo.findById(sessionId);
    if (!session) {
      throw new NotFoundError('Session');
    }
    if (session.userId !== userId) {
      throw new ForbiddenError('Access denied');
    }
    return session;
  }

  async update(
    userId: string,
    sessionId: string,
    data: { title?: string; status?: SessionStatus }
  ): Promise<Session> {
    const session = await this.getById(userId, sessionId);

    // Validate and map allowed fields
    const updates: { title?: string; status?: SessionStatus } = {};

    if (data.title !== undefined) {
      if (data.title !== null && typeof data.title !== 'string') {
        throw new Error('Title must be a string or null');
      }
      updates.title = data.title;
    }

    if (data.status !== undefined) {
      if (data.status !== 'active' && data.status !== 'archived') {
        throw new Error('Status must be "active" or "archived"');
      }
      updates.status = data.status;
    }

    if (Object.keys(updates).length === 0) {
      return session;
    }

    const updated = await this.sessionRepo.update(session.id, updates);
    if (!updated) {
      throw new Error('Failed to update session');
    }
    return updated;
  }

  async list(
    userId: string,
    options?: { agentId?: string; status?: SessionStatus; limit?: number; offset?: number; sortBy?: 'status' | 'createdAt' | 'updatedAt'; sortOrder?: 'asc' | 'desc' }
  ): Promise<{ sessions: Session[]; total: number }> {
    const [sessions, total] = await Promise.all([
      this.sessionRepo.findByUserId(userId, options),
      this.sessionRepo.count(userId, { agentId: options?.agentId, status: options?.status }),
    ]);
    return { sessions, total };
  }

  async delete(userId: string, sessionId: string): Promise<void> {
    // Check if incognito session
    if (sessionId.startsWith('incognito_')) {
      const incognitoSession = incognitoSessions.get(sessionId);
      if (!incognitoSession) {
        throw new NotFoundError('Session');
      }
      if (incognitoSession.userId !== userId) {
        throw new ForbiddenError('Access denied');
      }
      incognitoSessions.delete(sessionId);
      return;
    }

    // Persisted session
    const session = await this.getById(userId, sessionId);
    await this.messageRepo.deleteBy({ sessionId: session.id });
    await this.sessionRepo.deleteBy({ id: session.id });
  }

  /**
   * Delete sessions by ID(s) or agentId(s).
   * Users can only delete their own sessions.
   * Admins can delete any sessions.
   * Also deletes associated messages.
   */
  async deleteMany(
    userId: string,
    role: string,
    options: { id?: string | string[]; agentId?: string | string[] }
  ): Promise<number> {
    if (!options.id && !options.agentId) {
      throw new Error('At least one of id or agentId must be provided');
    }

    // For non-admin users, include userId in query to ensure they can only delete their own sessions
    const deleteOptions = role === 'admin' ? options : { ...options, userId };

    // Collect session IDs for message cleanup
    const sessionIdsToDelete: string[] = [];

    if (options.id) {
      const ids = Array.isArray(options.id) ? options.id : [options.id];
      sessionIdsToDelete.push(...ids);
    }

    if (options.agentId) {
      const agentIds = Array.isArray(options.agentId) ? options.agentId : [options.agentId];
      for (const agentId of agentIds) {
        const sessions = await this.sessionRepo.findByAgentId(agentId, role === 'admin' ? {} : { userId });
        sessionIdsToDelete.push(...sessions.map((s) => s.id));
      }
    }

    // Delete messages for all sessions
    if (sessionIdsToDelete.length > 0) {
      await this.messageRepo.deleteBy({ sessionId: sessionIdsToDelete });
    }

    return this.sessionRepo.deleteBy(deleteOptions);
  }

  async getMessages(
    userId: string,
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<Message[]> {
    // Check if incognito session
    if (sessionId.startsWith('incognito_')) {
      const incognitoSession = incognitoSessions.get(sessionId);
      if (!incognitoSession) {
        throw new NotFoundError('Session');
      }
      if (incognitoSession.userId !== userId) {
        throw new ForbiddenError('Access denied');
      }
      // Return messages from memory (with fake IDs and timestamps)
      const { limit = 50, offset = 0 } = options ?? {};
      return incognitoSession.messages.slice(offset, offset + limit).map((msg, idx) => ({
        id: `incognito_msg_${idx}`,
        sessionId,
        role: msg.role,
        content: msg.content,
        createdAt: new Date(incognitoSession.createdAt + idx * 1000),
      }));
    }

    // Persisted session
    await this.getById(userId, sessionId);
    return this.messageRepo.findBySessionId(sessionId, { ...options, order: 'desc' });
  }

  /**
   * Extract text response from run output (files are already extracted by executor)
   */
  private extractTextResponse(output: Record<string, unknown> | null): string {
    if (!output) {
      return 'No response generated.';
    }

    // Get text response from common output fields
    if (typeof output.response === 'string') {
      // Empty text (e.g. LLM ended its turn with tool calls only) would fail the required `content` validation
      return output.response.trim() !== '' ? output.response : 'No response generated.';
    }
    if (typeof output.value === 'string') {
      return output.value;
    }
    if (output.value && typeof (output.value as Record<string, unknown>).response === 'string') {
      return (output.value as Record<string, unknown>).response as string;
    }

    return JSON.stringify(output);
  }

  /**
   * Initialize chat session - handles both incognito and persisted sessions
   * Extracts common session setup logic from chat() and chatStream()
   */
  private async initChatSession(
    userId: string,
    agent: Agent,
    inputContent: string,
    options: ChatOptions,
    providers: ProviderConfig
  ): Promise<SessionSetupResult> {
    const { sessionId, incognito = false, ephemeral = false, title: requestedTitle } = options;
    let session: Session | null = null;
    let incognitoSession: IncognitoSession | null = null;
    let isNewSession = false;
    let messagesHistory: ChatMessage[] = [];
    let effectiveSessionId: string | null = null;

    const isIncognitoSessionId = sessionId?.startsWith('incognito_');

    // Resume existing incognito session
    if (isIncognitoSessionId && sessionId) {
      incognitoSession = incognitoSessions.get(sessionId) ?? null;
      if (!incognitoSession) {
        throw new NotFoundError('Incognito session expired or not found');
      }
      if (incognitoSession.userId !== userId) {
        throw new ForbiddenError('Access denied');
      }
      if (incognitoSession.agentId !== agent.id) {
        throw new ForbiddenError('Session belongs to a different agent');
      }
      incognitoSession.lastAccessedAt = Date.now();
      messagesHistory = [...incognitoSession.messages];
      effectiveSessionId = sessionId;
    }
    // Resume existing persisted session
    else if (sessionId) {
      session = await this.sessionRepo.findById(sessionId);
      if (!session) {
        throw new NotFoundError('Session');
      }
      if (session.userId !== userId) {
        throw new ForbiddenError('Access denied');
      }
      if (session.agentId !== agent.id) {
        throw new ForbiddenError('Session belongs to a different agent');
      }
      effectiveSessionId = sessionId;
    }
    // Ephemeral incognito: no session at all
    else if (incognito && ephemeral) {
      // Nothing to set up - run executes without session context
    }
    // Create new incognito session (in-memory)
    else if (incognito) {
      const newSessionId = `incognito_${crypto.randomUUID()}`;
      incognitoSession = {
        userId,
        agentId: agent.id,
        messages: [],
        notes: null,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };
      incognitoSessions.set(newSessionId, incognitoSession);
      effectiveSessionId = newSessionId;
      isNewSession = true;
    }
    // Create new persisted session
    else {
      const title = requestedTitle
        ?? (await this.generateTitle(inputContent, providers).catch(() => {}) || '');
      session = await this.sessionRepo.create({
        userId,
        agentId: agent.id,
        title,
        incognito: false,
      });
      effectiveSessionId = session.id;
      isNewSession = true;
    }

    // Get session notes from persisted session or incognito session
    const sessionNotes = session?.notes ?? incognitoSession?.notes ?? null;

    return {
      session,
      incognitoSession,
      effectiveSessionId,
      isNewSession,
      messagesHistory,
      sessionNotes,
    };
  }

  /**
   * Collect tool calls made by the run's top-level LLM nodes, in execution order.
   * Failed nodes contribute the calls made before the error.
   * Sub-agent internals are not included - an agent tool shows up as a single call.
   */
  private collectToolCalls(run: Run): ToolCall[] | undefined {
    const toolCalls = Object.values(run.nodeStates ?? {})
      .filter((state) => state.nodeType === 'llm')
      .sort((a, b) => (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0))
      .flatMap((state) => (
        (state.output as { toolCalls?: ExecutedToolCall[] } | null)?.toolCalls
        ?? state.errorDetails?.toolCalls
        ?? []
      ))
      .map((tc) => ({
        id: tc.id,
        name: tc.name,
        status: typeof tc.result === 'object' && tc.result !== null && 'error' in tc.result ? 'failed' as const : 'completed' as const,
      }));
    return toolCalls.length > 0 ? toolCalls : undefined;
  }

  /**
   * Run paused on human nodes: save a 'waiting' assistant message (the prompts) so the
   * chat history can show the pending question. It is replaced when the resumed run finishes.
   */
  private async waitingResult(
    session: Session | null,
    sessionId: string | null,
    runId: string,
    isNewSession: boolean,
    waitingFor: HumanInputRequest[] | undefined
  ): Promise<ChatResult> {
    const waiting = waitingFor ?? [];
    if (session) {
      await this.saveRunMessage(session.id, runId, {
        content: waitingContent(waiting),
        status: 'waiting',
        waitingFor: waiting,
      });
    }
    return { sessionId, response: '', files: [], runId, isNewSession, waiting };
  }

  /**
   * Reconcile a chat run's 'waiting' message with the run's current state and return the chat result
   * (same shape as chat()). Used for everything after the first pause - resumed run finishing or
   * pausing again, cancel while waiting - where no chat() call is around to save messages.
   * Only updates an existing 'waiting' message, never creates one: the turn that started the run
   * owns message creation, so the two can't produce duplicates.
   * Throws AgentExecutionError if the run failed. Returns null for runs outside a chat session.
   */
  async reconcileRunMessage(run: Run): Promise<ChatResult | null> {
    if (!run.sessionId) {
      return null;
    }
    const base = { sessionId: run.sessionId, runId: run.id, isNewSession: false };
    const updateWaiting = (data: Pick<CreateMessageDTO, 'content' | 'toolCalls' | 'files' | 'status' | 'waitingFor'>) =>
      this.messageRepo.updateWaitingByRunId(run.id, data);

    switch (run.status) {
    case 'waiting': {
      const waiting = run.waitingFor ?? [];
      await updateWaiting({ content: waitingContent(waiting), status: 'waiting', waitingFor: waiting });
      return { ...base, response: '', files: [], waiting };
    }
    case 'failed': {
      const errorMessage = run.error ?? 'Agent execution failed';
      await updateWaiting({ content: errorMessage, toolCalls: this.collectToolCalls(run), status: 'failed' });
      throw new AgentExecutionError(errorMessage, run.id);
    }
    case 'cancelled':
      await updateWaiting({ content: CANCELLED_RUN_MESSAGE, status: 'cancelled' });
      return { ...base, response: '', files: [], cancelled: true };
    case 'completed': {
      const responseText = this.extractTextResponse(resolveRunOutput(run));
      const fileRefs = run.files ?? [];
      await updateWaiting({
        content: responseText,
        toolCalls: this.collectToolCalls(run),
        files: fileRefs.length > 0 ? fileRefs : undefined,
        status: 'completed',
      });
      return { ...base, response: responseText, files: this.toExtractedFiles(fileRefs) };
    }
    default:
      return null;
    }
  }

  /**
   * Update the run's 'waiting' assistant message or create the message
   */
  private async saveRunMessage(
    sessionId: string,
    runId: string,
    data: Pick<CreateMessageDTO, 'content' | 'toolCalls' | 'files' | 'status' | 'waitingFor'>
  ): Promise<void> {
    const updated = await this.messageRepo.updateWaitingByRunId(runId, data);
    if (!updated) {
      await this.messageRepo.create({ sessionId, runId, role: 'assistant', ...data });
    }
  }

  private toExtractedFiles(fileRefs: string[]): ExtractedFile[] {
    return fileRefs.map((ref) => ({
      mimeType: 'application/octet-stream', // Will be resolved when fetching
      data: '', // Data is in DB, not returned here
      field: ref.split(':')[2] ?? 'file',
    }));
  }

  /**
   * Save the assistant message for a failed run: error as content, plus tool calls made before the failure
   */
  private async saveFailedRunMessage(
    session: Session | null,
    incognitoSession: IncognitoSession | null,
    run: Run,
    errorMessage: string
  ): Promise<void> {
    if (incognitoSession) {
      incognitoSession.messages.push({ role: 'assistant', content: `[previous turn failed: ${errorMessage}]` });
    }
    if (session) {
      await this.messageRepo.create({
        sessionId: session.id,
        runId: run.id,
        role: 'assistant',
        content: errorMessage,
        toolCalls: this.collectToolCalls(run),
        status: 'failed',
      });
    }
  }

  /**
   * Save the assistant message for a run stopped via cancel, with tool calls made before it was stopped
   */
  private async saveCancelledRunMessage(
    session: Session | null,
    incognitoSession: IncognitoSession | null,
    runId: string,
    toolCalls: ToolCall[] | undefined
  ): Promise<void> {
    if (incognitoSession) {
      incognitoSession.messages.push({ role: 'assistant', content: `[${CANCELLED_RUN_MESSAGE}]` });
    }
    if (session) {
      await this.messageRepo.create({
        sessionId: session.id,
        runId,
        role: 'assistant',
        content: CANCELLED_RUN_MESSAGE,
        toolCalls,
        status: 'cancelled',
      });
    }
  }

  /**
   * Save user message to session (incognito or persisted)
   */
  private async saveUserMessage(
    session: Session | null,
    incognitoSession: IncognitoSession | null,
    inputContent: string
  ): Promise<void> {
    if (incognitoSession) {
      incognitoSession.messages.push({ role: 'user', content: inputContent });
    }
    if (session) {
      await this.messageRepo.create({
        sessionId: session.id,
        role: 'user',
        content: inputContent,
      });
    }
  }

  /**
   * Generate a short title for a session based on the first message (silent fail)
   */
  private async generateTitle(
    userMessage: string,
    providers: ProviderConfig
  ): Promise<string | undefined> {
    try {
      const prompt = userMessage.slice(0, 1000);
      const systemPrompt = 'Generate a very short title (max 6 words) for this conversation. Return only the title, no quotes or punctuation.';
      let title: string | undefined;

      if (providers.openai?.apiKey) {
        title = await this.generateTitleWithOpenAI(prompt, systemPrompt, providers);
      }
      else if (providers.anthropic?.apiKey) {
        title = await this.generateTitleWithAnthropic(prompt, systemPrompt, providers);
      }

      return title;
    }
    catch (error) {
      // Log error but don't throw - title generation is not critical
      console.error('Failed to generate session title:', error instanceof Error ? error.message : error);
      return;
    }
  }

  private async generateTitleWithOpenAI(
    prompt: string,
    systemPrompt: string,
    providers: ProviderConfig
  ): Promise<string | undefined> {
    const client = new OpenAI({
      apiKey: providers.openai!.apiKey,
      baseURL: providers.openai!.baseUrl,
    });

    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
      max_tokens: 30,
      temperature: 0.7,
    });

    return completion.choices[0]?.message?.content?.trim();
  }

  private async generateTitleWithAnthropic(
    prompt: string,
    systemPrompt: string,
    providers: ProviderConfig
  ): Promise<string | undefined> {
    const client = new Anthropic({
      apiKey: providers.anthropic!.apiKey,
      baseURL: providers.anthropic!.baseUrl,
    });

    const response = await client.messages.create({
      model: 'claude-3-5-haiku-latest',
      max_tokens: 30,
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
    });

    const textBlock = response.content.find(
      (block): block is Anthropic.TextBlock => block.type === 'text'
    );
    return textBlock?.text?.trim();
  }
}
