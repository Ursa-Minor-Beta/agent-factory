import mongoose from 'mongoose';
import { RunModel, RunDocument } from '../models/RunModel.js';
import type { IRunRepository, RunQueryOptions, RunQueryResult, RunSummaryQueryResult, RunWithChildrenQueryOptions } from '../../../../domain/interfaces/repositories/IRunRepository.js';
import type { Run, RunSummary, CreateRunDTO, RunStatus, NodeState, HumanInputRequest } from '../../../../domain/entities/Run.js';
import { RUN_STATUS_TRANSITIONS, isFinishedRunStatus } from '../../../../domain/entities/Run.js';
import type { LLMProvider, RunUsage, TokenUsage } from '../../../../engine/nodes/llm/types.js';

export class MongoRunRepository implements IRunRepository {
  private toEntity(doc: RunDocument & { agentName?: string }, childDocs?: (RunDocument & { agentName?: string })[]): Run {
    const nodeStates: Record<string, NodeState> = {};
    if (doc.nodeStates) {
      // Handle both Map (from Mongoose) and plain object (from aggregation)
      if (doc.nodeStates instanceof Map) {
        doc.nodeStates.forEach((value, key) => {
          nodeStates[key] = value;
        });
      }
      else {
        // Plain object from aggregation
        Object.entries(doc.nodeStates as unknown as Record<string, NodeState>).forEach(([key, value]) => {
          nodeStates[key] = value;
        });
      }
    }

    const run: Run = {
      id: doc._id.toString(),
      agentId: doc.agentId.toString(),
      agentName: doc.agentName,
      userId: doc.userId.toString(),
      input: doc.input,
      output: doc.output,
      files: doc.files,
      status: doc.status,
      nodeStates,
      error: doc.error,
      startedAt: doc.startedAt,
      completedAt: doc.completedAt,
      sessionId: doc.sessionId,
      parentRunId: doc.parentRunId?.toString(),
      triggeredBy: doc.triggeredBy,
      childRunIds: doc.childRunIds?.map((childId) => childId.toString()),
      usage: doc.usage,
      waitingFor: doc.waitingFor,
    };

    if (childDocs && childDocs.length > 0) {
      run.childRuns = childDocs.map((child) => this.toEntity(child));
    }

    return run;
  }

  private toSummary(doc: RunDocument & { agentName?: string }): RunSummary {
    const summary: RunSummary = {
      id: doc._id.toString(),
      agentId: doc.agentId.toString(),
      agentName: doc.agentName,
      userId: doc.userId.toString(),
      status: doc.status,
      error: doc.error,
      startedAt: doc.startedAt,
      completedAt: doc.completedAt,
      sessionId: doc.sessionId,
      parentRunId: doc.parentRunId?.toString(),
      triggeredBy: doc.triggeredBy,
      usage: doc.usage,
      waitingFor: doc.waitingFor,
    };

    if (doc.childRunIds && doc.childRunIds.length > 0) {
      summary.childRunIds = doc.childRunIds.map((childId) => childId.toString());
    }

    return summary;
  }

  // Populates agentName from the agents collection
  private static readonly AGENT_NAME_STAGES = [
    {
      $lookup: {
        from: 'agents',
        localField: 'agentId',
        foreignField: '_id',
        as: 'agent',
      },
    },
    { $addFields: { agentName: { $arrayElemAt: ['$agent.name', 0] } } },
    // Checkpoints can be large and are only read when resuming
    { $project: { agent: 0, checkpoint: 0 } },
  ];

  async findById(id: string): Promise<Run | null> {
    const results = await RunModel.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(id) } },
      ...MongoRunRepository.AGENT_NAME_STAGES,
    ]);
    return results.length > 0 ? this.toEntity(results[0] as RunDocument) : null;
  }

  async findByIdWithChildren(id: string): Promise<Run | null> {
    const results = await RunModel.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(id) } },
      ...MongoRunRepository.AGENT_NAME_STAGES,
      {
        $lookup: {
          from: 'runs',
          localField: '_id',
          foreignField: 'parentRunId',
          // Lightweight fields only - full child data loads separatly
          pipeline: [
            {
              $project: {
                _id: 1,
                agentId: 1,
                userId: 1,
                status: 1,
                error: 1,
                startedAt: 1,
                completedAt: 1,
                parentRunId: 1,
                triggeredBy: 1,
                usage: 1
              },
            },
            { $sort: { startedAt: 1 } },
            ...MongoRunRepository.AGENT_NAME_STAGES,
          ],
          as: 'childRuns',
        },
      },
    ]);

    if (results.length === 0) {
      return null;
    }

    const doc = results[0];
    const childDocs = doc.childRuns as RunDocument[];
    delete doc.childRuns;
    return this.toEntity(doc as RunDocument, childDocs);
  }

  async findByAgentId(agentId: string, limit = 50): Promise<Run[]> {
    const docs = await RunModel.find({ agentId })
      .sort({ startedAt: -1 })
      .limit(limit);
    return docs.map((doc) => this.toEntity(doc));
  }

  async findByUserId(userId: string, limit = 50): Promise<Run[]> {
    const docs = await RunModel.find({ userId })
      .sort({ startedAt: -1 })
      .limit(limit);
    return docs.map((doc) => this.toEntity(doc));
  }

  async findAll(options?: RunQueryOptions): Promise<RunQueryResult> {
    const query: Record<string, unknown> = {};

    if (options?.userId) {
      query.userId = options.userId;
    }
    if (options?.agentId) {
      query.agentId = options.agentId;
    }
    if (options?.sessionId) {
      query.sessionId = options.sessionId;
    }
    if (options?.status) {
      query.status = options.status;
    }
    if (options?.triggerType) {
      query['triggeredBy.triggerType'] = options.triggerType;
    }
    if (options?.scheduleId) {
      query['triggeredBy.scheduleId'] = options.scheduleId;
    }
    if (options?.startedAfter || options?.startedBefore) {
      query.startedAt = {};
      if (options.startedAfter) {
        (query.startedAt as Record<string, Date>).$gte = options.startedAfter;
      }
      if (options.startedBefore) {
        (query.startedAt as Record<string, Date>).$lte = options.startedBefore;
      }
    }

    const sortField = options?.sortBy ?? 'startedAt';
    const sortOrder = options?.sortOrder === 'asc' ? 1 : -1;

    const [docs, total] = await Promise.all([
      RunModel.find(query)
        .sort({ [sortField]: sortOrder })
        .skip(options?.skip ?? 0)
        .limit(options?.limit ?? 50),
      RunModel.countDocuments(query),
    ]);

    return {
      runs: docs.map((doc) => this.toEntity(doc)),
      total,
    };
  }

  async create(data: CreateRunDTO): Promise<Run> {
    const doc = await RunModel.create({
      agentId: data.agentId,
      userId: data.userId,
      input: data.input,
      sessionId: data.sessionId,
      status: 'pending',
      nodeStates: new Map(),
      startedAt: new Date(),
      parentRunId: data.parentRunId ? new mongoose.Types.ObjectId(data.parentRunId) : undefined,
      triggeredBy: data.triggeredBy,
    });
    return this.toEntity(doc);
  }

  async updateStatus(
    id: string,
    status: RunStatus,
    error?: string | null
  ): Promise<Run | null> {
    const update: Record<string, unknown> = { status };
    if (error !== undefined) {
      update['error'] = error;
    }
    const finished = isFinishedRunStatus(status);
    if (finished) {
      update['completedAt'] = new Date();
    }

    // Finished: drop checkpoint + requests; resumed (waiting -> running): drop the answered requests
    const unset = finished ? MongoRunRepository.SUSPENSION_FIELDS : status === 'running' ? { waitingFor: 1 } : undefined;
    return this.transition(id, status, unset ? { $set: update, $unset: unset } : { $set: update });
  }

  /**
   * Compare-and-set status change: applied only if the current status may move to `to`
   * (RUN_STATUS_TRANSITIONS). Returns null if the run is missing or the transition is not allowed.
   */
  private async transition(
    id: string,
    to: RunStatus,
    update: mongoose.UpdateQuery<RunDocument>,
    extraFilter: Record<string, unknown> = {}
  ): Promise<Run | null> {
    const doc = await RunModel.findOneAndUpdate(
      { _id: id, status: { $in: RUN_STATUS_TRANSITIONS[to] }, ...extraFilter },
      update,
      { returnDocument: 'after' }
    );
    return doc ? this.toEntity(doc) : null;
  }

  async updateNodeState(
    id: string,
    nodeId: string,
    state: Partial<NodeState>
  ): Promise<Run | null> {
    const update: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(state)) {
      update[`nodeStates.${nodeId}.${key}`] = value;
    }

    const doc = await RunModel.findByIdAndUpdate(id, { $set: update }, { returnDocument: 'after' });
    return doc ? this.toEntity(doc) : null;
  }

  async setOutput(id: string, output: Record<string, unknown>): Promise<Run | null> {
    const doc = await RunModel.findByIdAndUpdate(
      id,
      { $set: { output } },
      { returnDocument: 'after' }
    );
    return doc ? this.toEntity(doc) : null;
  }

  async complete(id: string, output: Record<string, unknown>, files?: string[]): Promise<Run | null> {
    const update: Record<string, unknown> = {
      status: 'completed',
      output,
      completedAt: new Date(),
    };
    if (files && files.length > 0) {
      update.files = files;
    }
    return this.transition(id, 'completed', { $set: update, $unset: MongoRunRepository.SUSPENSION_FIELDS });
  }

  async fail(id: string, error: string): Promise<Run | null> {
    return this.transition(id, 'failed', {
      $set: {
        status: 'failed',
        error,
        completedAt: new Date(),
      },
      $unset: MongoRunRepository.SUSPENSION_FIELDS,
    });
  }

  // Cleared once a run finishes
  private static readonly SUSPENSION_FIELDS = { waitingFor: 1, checkpoint: 1 } as const;

  async suspend(id: string, waitingFor: HumanInputRequest[], checkpoint: string): Promise<Run | null> {
    return this.transition(id, 'waiting', { $set: { status: 'waiting', waitingFor, checkpoint } });
  }

  async getCheckpoint(id: string): Promise<string | null> {
    const doc = await RunModel.findById(id).select('+checkpoint').lean();
    return doc?.checkpoint ?? null;
  }

  async claimWaiting(id: string, requestId: string): Promise<boolean> {
    const run = await this.transition(
      id,
      'running',
      { $set: { status: 'running' }, $unset: { waitingFor: 1 } },
      { status: 'waiting', 'waitingFor.id': requestId }
    );
    return run !== null;
  }

  async cancel(id: string): Promise<Run | null> {
    // Atomic cancel: pending -> cancelled, running -> cancelling
    // Uses aggregation pipeline update (MongoDB 4.2+) for conditional logic
    const doc = await RunModel.findOneAndUpdate(
      { _id: id, status: { $in: ['pending', 'running'] } },
      [
        {
          $set: {
            status: {
              $cond: { if: { $eq: ['$status', 'pending'] }, then: 'cancelled', else: 'cancelling' },
            },
            completedAt: {
              $cond: { if: { $eq: ['$status', 'pending'] }, then: new Date(), else: '$completedAt' },
            },
          },
        },
      ],
      { returnDocument: 'after', updatePipeline: true }
    );
    return doc ? this.toEntity(doc) : null;
  }

  async findParentsWithChildren(options?: RunWithChildrenQueryOptions): Promise<RunQueryResult> {
    const match: Record<string, unknown> = {
      parentRunId: { $exists: false },
    };

    if (options?.userId) {
      match.userId = options.userId;
    }
    if (options?.agentId) {
      match.agentId = options.agentId;
    }
    if (options?.sessionId) {
      match.sessionId = options.sessionId;
    }
    if (options?.status) {
      match.status = options.status;
    }
    if (options?.triggerType) {
      match['triggeredBy.triggerType'] = options.triggerType;
    }
    if (options?.scheduleId) {
      match['triggeredBy.scheduleId'] = options.scheduleId;
    }
    if (options?.startedAfter || options?.startedBefore) {
      match.startedAt = {};
      if (options.startedAfter) {
        (match.startedAt as Record<string, Date>).$gte = options.startedAfter;
      }
      if (options.startedBefore) {
        (match.startedAt as Record<string, Date>).$lte = options.startedBefore;
      }
    }

    const sortField = options?.sortBy ?? 'startedAt';
    const sortOrder = options?.sortOrder === 'asc' ? 1 : -1;
    const skip = options?.skip ?? 0;
    const limit = options?.limit ?? 50;

    const [results, countResult] = await Promise.all([
      RunModel.aggregate([
        { $match: match },
        { $sort: { [sortField]: sortOrder } },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: 'runs',
            localField: '_id',
            foreignField: 'parentRunId',
            as: 'childRuns',
          },
        },
      ]),
      RunModel.countDocuments(match),
    ]);

    const runs = results.map((doc) => {
      const childDocs = doc.childRuns as RunDocument[];
      delete doc.childRuns;
      return this.toEntity(doc as RunDocument, childDocs);
    });

    return { runs, total: countResult };
  }

  // Summary projection - excludes input, output, nodeStates for efficiency
  private static readonly SUMMARY_PROJECTION = {
    _id: 1,
    agentId: 1,
    userId: 1,
    status: 1,
    error: 1,
    startedAt: 1,
    completedAt: 1,
    sessionId: 1,
    parentRunId: 1,
    triggeredBy: 1,
    childRunIds: 1,
    usage: 1,
    waitingFor: 1,
  };

  async findAllSummary(options?: RunQueryOptions): Promise<RunSummaryQueryResult> {
    const match: Record<string, unknown> = {};

    if (options?.userId) {
      match.userId = new mongoose.Types.ObjectId(options.userId);
    }
    if (options?.agentId) {
      match.agentId = new mongoose.Types.ObjectId(options.agentId);
    }
    if (options?.sessionId) {
      match.sessionId = options.sessionId;
    }
    if (options?.status) {
      match.status = options.status;
    }
    if (options?.triggerType) {
      match['triggeredBy.triggerType'] = options.triggerType;
    }
    if (options?.scheduleId) {
      match['triggeredBy.scheduleId'] = options.scheduleId;
    }
    if (options?.startedAfter || options?.startedBefore) {
      match.startedAt = {};
      if (options.startedAfter) {
        (match.startedAt as Record<string, Date>).$gte = options.startedAfter;
      }
      if (options.startedBefore) {
        (match.startedAt as Record<string, Date>).$lte = options.startedBefore;
      }
    }

    const sortField = options?.sortBy ?? 'startedAt';
    const sortOrder = options?.sortOrder === 'asc' ? 1 : -1;

    const [docs, total] = await Promise.all([
      RunModel.aggregate([
        { $match: match },
        { $sort: { [sortField]: sortOrder } },
        { $skip: options?.skip ?? 0 },
        { $limit: options?.limit ?? 50 },
        { $project: MongoRunRepository.SUMMARY_PROJECTION },
        {
          $lookup: {
            from: 'agents',
            localField: 'agentId',
            foreignField: '_id',
            as: 'agent',
          },
        },
        { $addFields: { agentName: { $arrayElemAt: ['$agent.name', 0] } } },
        { $project: { agent: 0 } },
      ]),
      RunModel.countDocuments(match),
    ]);

    return {
      runs: docs.map((doc) => this.toSummary(doc)),
      total,
    };
  }

  async findParentsWithChildIdsSummary(options?: RunWithChildrenQueryOptions): Promise<RunSummaryQueryResult> {
    const match: Record<string, unknown> = {
      parentRunId: { $exists: false },
    };

    if (options?.userId) {
      match.userId = new mongoose.Types.ObjectId(options.userId);
    }
    if (options?.agentId) {
      match.agentId = new mongoose.Types.ObjectId(options.agentId);
    }
    if (options?.sessionId) {
      match.sessionId = options.sessionId;
    }
    if (options?.status) {
      match.status = options.status;
    }
    if (options?.triggerType) {
      match['triggeredBy.triggerType'] = options.triggerType;
    }
    if (options?.scheduleId) {
      match['triggeredBy.scheduleId'] = options.scheduleId;
    }
    if (options?.startedAfter || options?.startedBefore) {
      match.startedAt = {};
      if (options.startedAfter) {
        (match.startedAt as Record<string, Date>).$gte = options.startedAfter;
      }
      if (options.startedBefore) {
        (match.startedAt as Record<string, Date>).$lte = options.startedBefore;
      }
    }

    const sortField = options?.sortBy ?? 'startedAt';
    const sortOrder = options?.sortOrder === 'asc' ? 1 : -1;
    const skip = options?.skip ?? 0;
    const limit = options?.limit ?? 50;

    const [results, countResult] = await Promise.all([
      RunModel.aggregate([
        { $match: match },
        { $project: MongoRunRepository.SUMMARY_PROJECTION },
        { $sort: { [sortField]: sortOrder } },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: 'agents',
            localField: 'agentId',
            foreignField: '_id',
            as: 'agent',
          },
        },
        { $addFields: { agentName: { $arrayElemAt: ['$agent.name', 0] } } },
        { $project: { agent: 0 } },
      ]),
      RunModel.countDocuments(match),
    ]);

    return {
      runs: results.map((doc) => this.toSummary(doc as RunDocument)),
      total: countResult,
    };
  }

  async addUsage(id: string, provider: LLMProvider, usage: TokenUsage): Promise<Run | null> {
    const inc: Record<string, number> = {
      [`usage.${provider}.inputTokens`]: usage.inputTokens,
      [`usage.${provider}.outputTokens`]: usage.outputTokens,
    };

    // Only include optional fields if they have values
    if (usage.cachedTokens) {
      inc[`usage.${provider}.cachedTokens`] = usage.cachedTokens;
    }
    if (usage.reasoningTokens) {
      inc[`usage.${provider}.reasoningTokens`] = usage.reasoningTokens;
    }
    if (usage.cacheCreationTokens) {
      inc[`usage.${provider}.cacheCreationTokens`] = usage.cacheCreationTokens;
    }
    if (usage.cacheReadTokens) {
      inc[`usage.${provider}.cacheReadTokens`] = usage.cacheReadTokens;
    }

    const doc = await RunModel.findByIdAndUpdate(
      id,
      { $inc: inc },
      { returnDocument: 'after' }
    );
    return doc ? this.toEntity(doc) : null;
  }

  async rollUpChildRun(parentId: string, childRunIds: string[], usage?: RunUsage): Promise<void> {
    const inc: Record<string, number> = {};
    for (const [provider, tokens] of Object.entries(usage ?? {})) {
      for (const [key, value] of Object.entries(tokens as TokenUsage)) {
        if (value) {
          inc[`usage.${provider}.${key}`] = value;
        }
      }
    }

    const update: Record<string, unknown> = {
      $push: { childRunIds: { $each: childRunIds.map((childId) => new mongoose.Types.ObjectId(childId)) } },
    };
    if (Object.keys(inc).length > 0) {
      update.$inc = inc;
    }

    await RunModel.updateOne({ _id: parentId }, update);
  }

  async deleteBy(options: { id?: string | string[]; agentId?: string | string[]; userId?: string }): Promise<number> {
    const query: Record<string, unknown> = {};

    if (options.id) {
      query._id = Array.isArray(options.id)
        ? { $in: options.id.map((idStr) => new mongoose.Types.ObjectId(idStr)) }
        : new mongoose.Types.ObjectId(options.id);
    }

    if (options.agentId) {
      query.agentId = Array.isArray(options.agentId) ? { $in: options.agentId } : options.agentId;
    }

    if (options.userId) {
      query.userId = options.userId;
    }

    return (await RunModel.deleteMany(query)).deletedCount ?? 0;
  }

  async cancelChildRuns(parentRunId: string, error?: string): Promise<string[]> {
    // Find all descendants recursively using $graphLookup
    const descendants = await RunModel.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(parentRunId) } },
      {
        $graphLookup: {
          from: 'runs',
          startWith: '$_id',
          connectFromField: '_id',
          connectToField: 'parentRunId',
          as: 'descendants',
        },
      },
      { $unwind: '$descendants' },
      { $replaceRoot: { newRoot: '$descendants' } },
      { $match: { status: { $in: RUN_STATUS_TRANSITIONS.cancelled } } },
      { $project: { _id: 1 } },
    ]);

    if (descendants.length === 0) {
      return [];
    }

    const childIds = descendants.map((d) => d._id);
    const updateData: Record<string, unknown> = {
      status: 'cancelled',
      completedAt: new Date(),
    };
    if (error) {
      updateData.error = error;
    }

    // Same compare-and-set as single runs - a child finishing meanwhile keeps its status
    await RunModel.updateMany(
      { _id: { $in: childIds }, status: { $in: RUN_STATUS_TRANSITIONS.cancelled } },
      { $set: updateData, $unset: MongoRunRepository.SUSPENSION_FIELDS }
    );

    return childIds.map((id: mongoose.Types.ObjectId) => id.toString());
  }
}
