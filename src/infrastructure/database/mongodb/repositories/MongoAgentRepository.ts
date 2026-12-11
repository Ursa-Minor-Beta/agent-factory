import mongoose from 'mongoose';
import { AgentModel, AgentDocument } from '../models/AgentModel.js';
import type { IAgentRepository, AgentGraphQuery } from '../../../../domain/interfaces/repositories/IAgentRepository.js';
import type {
  Agent,
  AgentWithDetails,
  AgentListItem,
  AgentGitHubInfo,
  CreateAgentDTO,
  UpdateAgentDTO,
  AgentQueryOptions,
  AgentListResult,
  AgentGraphItem,
} from '../../../../domain/entities/Agent.js';
import { extractAgentReferences } from '../../../../domain/services/agent-graph.service.js';

export class MongoAgentRepository implements IAgentRepository {
  private toEntity(doc: AgentDocument): Agent {
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      name: doc.name,
      description: doc.description,
      nodes: doc.nodes,
      editorData: doc.editorData,
      settings: doc.settings,
      workspaceId: doc.workspaceId?.toString(),
      references: doc.references,
      systemName: doc.systemName,
      defaultName: doc.defaultName,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async findById(id: string): Promise<AgentWithDetails | null> {
    const [doc] = await AgentModel.aggregate<AgentDocument & {
      workspaceName?: string;
      github?: AgentGitHubInfo;
    }>([
      { $match: { _id: new mongoose.Types.ObjectId(id) } },
      {
        $lookup: {
          from: 'workspaces',
          localField: 'workspaceId',
          foreignField: '_id',
          as: 'workspace',
        },
      },
      {
        $unwind: {
          path: '$workspace',
          preserveNullAndEmptyArrays: true,
        },
      },
      // Lookup GitHub sync (main agent or subagent in agentIdMap)
      {
        $lookup: {
          from: 'githubsyncs',
          let: { agentId: '$_id', agentUserId: '$userId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$userId', '$$agentUserId'] },
                    { $eq: ['$entityType', 'agent'] },
                    {
                      $or: [
                        { $eq: ['$entityId', '$$agentId'] },
                        {
                          $in: [
                            { $toString: '$$agentId' },
                            {
                              $map: {
                                input: { $objectToArray: { $ifNull: ['$agentIdMap', {}] } },
                                as: 'kv',
                                in: '$$kv.v',
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { $limit: 1 },
            {
              $project: {
                repository: 1,
                path: 1,
                entityId: 1,
                isRootMatch: { $eq: ['$entityId', '$$agentId'] },
              },
            },
          ],
          as: 'githubSync',
        },
      },
      {
        $unwind: {
          path: '$githubSync',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          workspaceName: '$workspace.name',
          github: {
            $cond: {
              if: { $ifNull: ['$githubSync', false] },
              then: {
                $mergeObjects: [
                  {
                    repository: '$githubSync.repository',
                    path: '$githubSync.path',
                  },
                  {
                    $cond: {
                      if: '$githubSync.isRootMatch',
                      then: {},
                      else: { rootId: { $toString: '$githubSync.entityId' } },
                    },
                  },
                ],
              },
              else: '$$REMOVE',
            },
          },
        },
      },
      {
        $project: {
          workspace: 0,
          githubSync: 0,
        },
      },
    ]);

    return doc ? this.toEntityWithDetails(doc) : null;
  }

  private toEntityWithDetails(doc: AgentDocument & {
    workspaceName?: string;
    github?: AgentGitHubInfo;
  }): AgentWithDetails {
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      name: doc.name,
      description: doc.description,
      nodes: doc.nodes,
      editorData: doc.editorData,
      settings: doc.settings,
      workspaceId: doc.workspaceId?.toString(),
      workspaceName: doc.workspaceName,
      references: doc.references,
      systemName: doc.systemName,
      defaultName: doc.defaultName,
      github: doc.github,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async findByUserId(userId: string, options: AgentQueryOptions = {}): Promise<AgentListResult> {
    const matchQuery: Record<string, unknown> = { userId: new mongoose.Types.ObjectId(userId) };

    // Filters
    if (options.id) {
      matchQuery._id = new mongoose.Types.ObjectId(options.id);
    }
    if (options.name) {
      matchQuery.name = { $regex: options.name, $options: 'i' };
    }
    if (options.description) {
      matchQuery.description = { $regex: options.description, $options: 'i' };
    }
    if (options.workspaceId !== undefined) {
      matchQuery.workspaceId = options.workspaceId === null
        ? null
        : new mongoose.Types.ObjectId(options.workspaceId);
    }
    if (options.createdAfter) {
      matchQuery.createdAt = { ...((matchQuery.createdAt as object) || {}), $gte: options.createdAfter };
    }
    if (options.createdBefore) {
      matchQuery.createdAt = { ...((matchQuery.createdAt as object) || {}), $lte: options.createdBefore };
    }

    // Sorting
    const sortField = options.sortBy || 'updatedAt';
    const sortOrder = options.sortOrder === 'asc' ? 1 : -1;
    const sort: Record<string, 1 | -1> = { [sortField]: sortOrder };

    // Pagination
    const skip = options.skip || 0;
    const limit = options.limit || 50;

    const [result] = await AgentModel.aggregate<{
      data: Array<Omit<AgentDocument, 'nodes'> & {
        workspaceName?: string;
        github?: AgentGitHubInfo;
        nodesCount?: number;
      }>;
      total: Array<{ count: number }>;
    }>([
      { $match: matchQuery },
      {
        $addFields: {
          nodesCount: { $size: '$nodes' },
        },
      },
      {
        $project: {
          nodes: 0,
          editorData: 0
        },
      },
      {
        $lookup: {
          from: 'workspaces',
          localField: 'workspaceId',
          foreignField: '_id',
          as: 'workspace',
        },
      },
      {
        $unwind: {
          path: '$workspace',
          preserveNullAndEmptyArrays: true,
        },
      },
      // Lookup GitHub sync (main agent or subagent in agentIdMap)
      {
        $lookup: {
          from: 'githubsyncs',
          let: { agentId: '$_id', agentUserId: '$userId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$userId', '$$agentUserId'] },
                    { $eq: ['$entityType', 'agent'] },
                    {
                      $or: [
                        // Main agent (current behavior)
                        { $eq: ['$entityId', '$$agentId'] },
                        // Subagent (in agentIdMap values)
                        {
                          $in: [
                            { $toString: '$$agentId' },
                            {
                              $map: {
                                input: { $objectToArray: { $ifNull: ['$agentIdMap', {}] } },
                                as: 'kv',
                                in: '$$kv.v',
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { $limit: 1 },
            {
              $project: {
                repository: 1,
                path: 1,
                entityId: 1,
                isRootMatch: { $eq: ['$entityId', '$$agentId'] },
              },
            },
          ],
          as: 'githubSync',
        },
      },
      {
        $unwind: {
          path: '$githubSync',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          workspaceName: '$workspace.name',
          github: {
            $cond: {
              if: { $ifNull: ['$githubSync', false] },
              then: {
                $mergeObjects: [
                  {
                    repository: '$githubSync.repository',
                    path: '$githubSync.path',
                  },
                  {
                    $cond: {
                      if: '$githubSync.isRootMatch',
                      then: {},
                      else: { rootId: { $toString: '$githubSync.entityId' } },
                    },
                  },
                ],
              },
              else: '$$REMOVE',
            },
          },
        },
      },
      {
        $project: {
          workspace: 0,
          githubSync: 0,
        },
      },
      {
        $facet: {
          data: [
            { $sort: sort },
            { $skip: skip },
            { $limit: limit },
          ],
          total: [{ $count: 'count' }],
        },
      },
    ]);

    const docs = result?.data ?? [];
    const total = result?.total[0]?.count ?? 0;

    return {
      agents: docs.map((doc) => this.toListItem(doc)),
      total,
    };
  }

  private toListItem(doc: Omit<AgentDocument, 'nodes'> & {
    workspaceName?: string;
    github?: AgentGitHubInfo;
    nodesCount?: number;
  }): AgentListItem {
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      name: doc.name,
      description: doc.description,
      editorData: doc.editorData,
      settings: doc.settings,
      workspaceId: doc.workspaceId?.toString(),
      workspaceName: doc.workspaceName,
      systemName: doc.systemName,
      defaultName: doc.defaultName,
      github: doc.github,
      nodesCount: doc.nodesCount,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async findSystemAgentByName(name: string): Promise<Agent | null> {
    const doc = await AgentModel.findOne({ systemName: name });
    return doc ? this.toEntity(doc) : null;
  }

  async findAllSystemAgents(): Promise<Agent[]> {
    const docs = await AgentModel.find({ systemName: { $exists: true, $ne: null } }).sort({ name: 1 });
    return docs.map((doc) => this.toEntity(doc));
  }

  async findBySystemName(systemName: string): Promise<Agent | null> {
    const doc = await AgentModel.findOne({ systemName });
    return doc ? this.toEntity(doc) : null;
  }

  async findByDefaultName(defaultName: string): Promise<Agent | null> {
    const doc = await AgentModel.findOne({ defaultName });
    return doc ? this.toEntity(doc) : null;
  }

  async create(data: CreateAgentDTO): Promise<Agent> {
    const doc = await AgentModel.create({
      userId: data.userId,
      name: data.name,
      description: data.description ?? '',
      nodes: data.nodes ?? [],
      references: extractAgentReferences(data.nodes),
      editorData: data.editorData,
      settings: data.settings,
      workspaceId: data.workspaceId,
      defaultName: data.defaultName,
    });
    return this.toEntity(doc);
  }

  async createSystemAgent(data: CreateAgentDTO): Promise<Agent> {
    const doc = await AgentModel.create({
      userId: data.userId,
      name: data.name,
      description: data.description ?? '',
      nodes: data.nodes ?? [],
      references: extractAgentReferences(data.nodes),
      systemName: data.systemName,
      workspaceId: data.workspaceId
    });
    return this.toEntity(doc);
  }

  async update(id: string, data: UpdateAgentDTO): Promise<Agent | null> {
    const update = data.nodes ? { ...data, references: extractAgentReferences(data.nodes) } : data;
    const doc = await AgentModel.findByIdAndUpdate(id, { $set: update }, { returnDocument: 'after' });
    return doc ? this.toEntity(doc) : null;
  }

  async delete(options: { id?: string; workspaceId?: string; userId?: string }): Promise<number> {
    const query: Record<string, unknown> = {};
    if (options.id) query._id = options.id;
    if (options.workspaceId) query.workspaceId = options.workspaceId;
    if (options.userId) query.userId = options.userId;
    const result = await AgentModel.deleteMany(query);
    return result.deletedCount;
  }

  async count(): Promise<number> {
    return AgentModel.countDocuments();
  }

  async findGraphItems(query: AgentGraphQuery): Promise<AgentGraphItem[]> {
    const match: Record<string, unknown> = { userId: new mongoose.Types.ObjectId(query.userId) };
    if (query.workspaceId) {
      match.workspaceId = new mongoose.Types.ObjectId(query.workspaceId);
    }
    if (query.ids) {
      const ids = query.ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
      match._id = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
      // Referenced system agents may belong to another user
      delete match.userId;
      match.$or = [{ userId: new mongoose.Types.ObjectId(query.userId) }, { systemName: { $exists: true, $ne: null } }];
    }
    if (query.referencedAgentIds) {
      match['references.targetAgentId'] = { $in: query.referencedAgentIds };
    }

    const docs = await AgentModel.aggregate<{
      _id: mongoose.Types.ObjectId;
      name: string;
      workspaceId?: mongoose.Types.ObjectId;
      workspaceName?: string;
      references?: AgentGraphItem['references'];
    }>([
      { $match: match },
      { $project: { name: 1, workspaceId: 1, references: 1 } },
      {
        $lookup: {
          from: 'workspaces',
          localField: 'workspaceId',
          foreignField: '_id',
          as: 'workspace',
        },
      },
      { $addFields: { workspaceName: { $first: '$workspace.name' } } },
      { $project: { workspace: 0 } },
    ]);

    return docs.map((doc) => ({
      id: doc._id.toString(),
      name: doc.name,
      workspaceId: doc.workspaceId?.toString(),
      workspaceName: doc.workspaceName,
      references: doc.references,
    }));
  }
}
