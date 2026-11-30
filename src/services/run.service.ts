import type { IRunRepository, RunQueryOptions, RunQueryResult, RunSummaryQueryResult, RunWithChildrenQueryOptions } from '../domain/interfaces/repositories/IRunRepository.js';
import type { IAgentRepository } from '../domain/interfaces/repositories/IAgentRepository.js';
import type { IProviderConfigRepository } from '../domain/interfaces/repositories/IProviderConfigRepository.js';
import type { IUserSecretRepository } from '../domain/interfaces/repositories/IUserSecretRepository.js';
import type { IUserVariableRepository } from '../domain/interfaces/repositories/IUserVariableRepository.js';
import type { Run, RunTrigger, HumanInputResponse } from '../domain/entities/Run.js';
import type { Agent } from '../domain/entities/Agent.js';
import { withCompletionResult, type RunManager, type RunCheckpoint } from '../engine/worker/index.js';
import { runRepoForAgent } from '../engine/minimal-run-repository.js';
import { ProviderConfigService } from './provider-config.service.js';
import { UserSecretService } from './user-secret.service.js';
import { UserVariableService } from './user-variable.service.js';
import { NotFoundError, ForbiddenError, ConflictError, ValidationError } from '../utils/errors.js';

export interface HumanInputAnswer {
  choice?: string;
  data?: unknown;
}

export interface CancelResult {
  run: Run;
  cancelledChildRunIds: string[];
}

export class RunService {
  private providerConfigService: ProviderConfigService;
  private userSecretService: UserSecretService;
  private userVariableService: UserVariableService;

  constructor(
    private runRepo: IRunRepository,
    private agentRepo: IAgentRepository,
    private runManager: RunManager,
    providerConfigRepo: IProviderConfigRepository,
    userSecretRepo: IUserSecretRepository,
    userVariableRepo: IUserVariableRepository
  ) {
    this.providerConfigService = new ProviderConfigService(providerConfigRepo);
    this.userSecretService = new UserSecretService(userSecretRepo);
    this.userVariableService = new UserVariableService(userVariableRepo);
  }

  async run(
    userId: string,
    agentId: string,
    input: Record<string, unknown>,
    triggeredBy: RunTrigger = { triggerType: 'api' }
  ): Promise<Run> {
    const { run, options } = await this.prepare(userId, agentId, input);

    // Execute in worker and wait for completion
    const result = await this.runManager.executeAndWait(run.id, options);

    // Fetch final run state from DB
    const finalRun = await this.runRepo.findById(run.id);
    if (!finalRun) {
      throw new Error('Run not found after execution');
    }

    return withCompletionResult(finalRun, result);
  }

  /**
   * Start a run in a worker without waiting for it.
   * `completion` resolves with the final run (never rejects) and can be awaited or ignored.
   */
  async start(
    userId: string,
    agentId: string,
    input: Record<string, unknown>,
    triggeredBy?: RunTrigger
  ): Promise<{ run: Run; completion: Promise<Run | null> }> {
    const { run, options } = await this.prepare(userId, agentId, input, triggeredBy);
    const completion = this.runManager
      .waitForCompletion(run.id)
      .then(async (result) => {
        const finalRun = await this.runRepo.findById(run.id);
        return finalRun ? withCompletionResult(finalRun, result) : null;
      })
      .catch(() => null);
    await this.runManager.startRun(run.id, options);
    return { run, completion };
  }

  private async prepare(
    userId: string,
    agentId: string,
    input: Record<string, unknown>,
    triggeredBy?: RunTrigger
  ) {
    const agent = await this.agentRepo.findById(agentId);
    if (!agent) {
      throw new NotFoundError('Agent');
    }
    if (agent.userId !== userId) {
      throw new ForbiddenError('Access denied');
    }

    // Create run record
    let run = await runRepoForAgent(agent, this.runRepo).create({
      agentId: agent.id,
      userId,
      input,
      triggeredBy,
    });

    // Update status to running
    run = (await this.runRepo.updateStatus(run.id, 'running'))!;

    return {
      run,
      options: {
        agent,
        input,
        userId,
        ...(await this.resolveScope(userId, agent)),
      },
    };
  }

  /**
   * Providers, secrets and variables for the agent's workspace (workspace-scoped takes precedence).
   * Resolved on every start/resume - never stored in run checkpoints.
   */
  private async resolveScope(userId: string, agent: Agent) {
    return {
      // Build provider config from stored defaults
      providers: await this.providerConfigService.buildExecutionConfig(userId, agent.workspaceId),
      // Pre-resolve all user secrets for {{secret:KEY}} interpolation
      resolvedSecrets: await this.userSecretService.buildSecretsMap(userId, agent.workspaceId),
      resolvedVariables: await this.userVariableService.buildVariablesMap(userId, agent.workspaceId),
    };
  }

  /**
   * Answer a human input request (run.waitingFor[].id, also of nested sub-agent runs) of a waiting top-level run and resume the run from its checkpoint in a new worker.
   * Returns the run as 'running'; its outcome is handled centrally (RunEventsService resolver).
   */
  async respondToHumanInput(
    userId: string,
    runId: string,
    requestId: string,
    answer: HumanInputAnswer
  ): Promise<Run> {
    const run = await this.getById(userId, runId);
    if (run.status !== 'waiting') {
      throw new ConflictError(`Run is ${run.status}, not waiting for input`);
    }
    const request = run.waitingFor?.find((r) => r.id === requestId);
    if (!request) {
      throw new ConflictError(`Run is not waiting for input request "${requestId}"`);
    }
    if (request.choices && (answer.choice === undefined || !request.choices.includes(answer.choice))) {
      throw new ValidationError(`choice must be one of: ${request.choices.join(', ')}`);
    }

    const serialized = await this.runRepo.getCheckpoint(runId);
    if (!serialized) {
      throw new Error('Waiting run has no checkpoint');
    }
    const checkpoint = JSON.parse(serialized) as RunCheckpoint;
    const scope = await this.resolveScope(checkpoint.userId, checkpoint.agent);

    // Compare-and-set waiting -> running: of concurrent answers and cancels only one wins.
    // A cancel landing between the claim and the worker start is caught by the worker's startup check
    if (!await this.runRepo.claimWaiting(runId, requestId)) {
      const current = await this.runRepo.findById(runId);
      throw new ConflictError(`Run is ${current?.status ?? 'unknown'}, not waiting for input request "${requestId}"`);
    }

    const response: HumanInputResponse = {
      choice: answer.choice ?? null,
      data: answer.data ?? null,
      respondedBy: userId,
      respondedAt: new Date().toISOString(),
    };

    try {
      await this.runManager.startRun(runId, {
        agent: checkpoint.agent,
        input: checkpoint.input,
        userId: checkpoint.userId,
        ...scope,
        sessionContext: checkpoint.sessionContext,
        maxParallelNodes: checkpoint.maxParallelNodes,
        // Passed down to sub-agent runs - a nested human node finds its answer by request id
        resume: { checkpoint, humanResponses: { [requestId]: response } },
      });
    }
    catch (error) {
      await this.runRepo.fail(runId, error instanceof Error ? error.message : String(error));
      throw error;
    }

    return (await this.runRepo.findById(runId))!;
  }

  /**
   * Cancel a running execution
   * Returns the cancelled run and IDs of any cancelled child runs.
   */
  async cancel(userId: string, runId: string): Promise<CancelResult> {
    // Verify ownership
    const run = await this.getById(userId, runId);

    // Check if run can be cancelled
    if (run.status !== 'pending' && run.status !== 'running' && run.status !== 'waiting') {
      throw new Error(`Cannot cancel run with status '${run.status}'`);
    }

    // Cancel via RunManager (handles both in-memory and DB-only cases)
    const { cancelled, cancelledChildRunIds } = await this.runManager.cancelRun(runId);
    if (!cancelled) {
      // Lost the compare-and-set: the run finished (or was answered and finished) meanwhile
      const current = await this.runRepo.findById(runId);
      throw new Error(`Cannot cancel run with status '${current?.status ?? 'unknown'}'`);
    }

    // Return updated run
    const updatedRun = await this.runRepo.findById(runId);
    if (!updatedRun) {
      throw new Error('Run not found after cancellation');
    }

    return { run: updatedRun, cancelledChildRunIds };
  }

  /**
   * Deliver a client (UI) tool result to the run waiting on it.
   * Returns false if the run is not active or the tool call is not pending.
   */
  async submitClientToolResult(userId: string, runId: string, toolCallId: string, result: unknown): Promise<boolean> {
    // Verify ownership
    await this.getById(userId, runId);
    return this.runManager.submitClientToolResult(runId, toolCallId, result);
  }

  async getById(userId: string, runId: string): Promise<Run> {
    const run = await this.runRepo.findById(runId);
    if (!run) {
      throw new NotFoundError('Run');
    }
    if (run.userId !== userId) {
      throw new ForbiddenError('Access denied');
    }
    return run;
  }

  async getByIdWithChildren(userId: string, runId: string): Promise<Run> {
    const run = await this.runRepo.findByIdWithChildren(runId);
    if (!run) {
      throw new NotFoundError('Run');
    }
    if (run.userId !== userId) {
      throw new ForbiddenError('Access denied');
    }
    return run;
  }

  async listByAgent(userId: string, agentId: string, limit = 50): Promise<Run[]> {
    const agent = await this.agentRepo.findById(agentId);
    if (!agent) {
      throw new NotFoundError('Agent');
    }
    if (agent.userId !== userId) {
      throw new ForbiddenError('Access denied');
    }

    return this.runRepo.findByAgentId(agentId, limit);
  }

  async listByUser(userId: string, limit = 50): Promise<Run[]> {
    return this.runRepo.findByUserId(userId, limit);
  }

  async listAll(options?: RunQueryOptions): Promise<RunQueryResult> {
    return this.runRepo.findAll(options);
  }

  async listParentsWithChildren(options?: RunWithChildrenQueryOptions): Promise<RunQueryResult> {
    return this.runRepo.findParentsWithChildren(options);
  }

  // Summary methods - for list views without heavy data
  async listAllSummary(options?: RunQueryOptions): Promise<RunSummaryQueryResult> {
    return this.runRepo.findAllSummary(options);
  }

  async listParentsWithChildIdsSummary(options?: RunWithChildrenQueryOptions): Promise<RunSummaryQueryResult> {
    return this.runRepo.findParentsWithChildIdsSummary(options);
  }

  /**
   * Delete runs by ID(s) or agentId(s).
   * Users can only delete their own runs (userId included in query).
   * Admins can delete any runs.
   */
  async delete(
    userId: string,
    role: string,
    options: { id?: string | string[]; agentId?: string | string[] }
  ): Promise<number> {
    if (!options.id && !options.agentId) {
      throw new Error('At least one of id or agentId must be provided');
    }

    // For non-admin users, include userId in query to ensure they can only delete their own runs
    const deleteOptions = role === 'admin' ? options : { ...options, userId };

    return this.runRepo.deleteBy(deleteOptions);
  }
}
