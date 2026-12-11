import { Types } from 'mongoose';
import { WebhookModel, WebhookDocument } from '../models/WebhookModel.js';
import { AgentModel } from '../models/AgentModel.js';
import type { IWebhookRepository } from '../../../../domain/interfaces/repositories/IWebhookRepository.js';
import type {
  Webhook,
  CreateWebhookDTO,
  UpdateWebhookDTO,
  WebhookQueryOptions,
  WebhookListResult,
} from '../../../../domain/entities/Webhook.js';
import { escapeRegex } from '../../../../utils/regex.js';

interface WebhookWithAgent extends WebhookDocument {
  agent?: { name: string }[];
}

export class MongoWebhookRepository implements IWebhookRepository {
  private toEntity(doc: WebhookDocument, agentName?: string): Webhook {
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      agentId: doc.agentId.toString(),
      agentName,
      name: doc.name,
      token: doc.token,
      enabled: doc.enabled,
      handler: doc.handler ?? null,
      lastTriggeredAt: doc.lastTriggeredAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async findById(id: string): Promise<Webhook | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await WebhookModel.findById(id);
    return doc ? this.toEntity(doc) : null;
  }

  async findByUserId(userId: string, options: WebhookQueryOptions = {}): Promise<WebhookListResult> {
    const query: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (options.agentId) query.agentId = new Types.ObjectId(options.agentId);
    if (options.workspaceId !== undefined) {
      // Webhooks inherit the workspace of their agent
      const agentIds = await AgentModel.distinct('_id', {
        userId: new Types.ObjectId(userId),
        workspaceId: options.workspaceId === null ? null : new Types.ObjectId(options.workspaceId),
      });
      query.agentId = options.agentId
        ? { $in: agentIds.filter((id) => id.toString() === options.agentId) }
        : { $in: agentIds };
    }
    if (options.name) query.name = { $regex: escapeRegex(options.name), $options: 'i' };
    if (options.enabled !== undefined) query.enabled = options.enabled;

    const sortDirection = options.sortOrder === 'asc' ? 1 : -1;

    const [docs, total] = await Promise.all([
      WebhookModel.aggregate<WebhookWithAgent>([
        { $match: query },
        { $sort: { [options.sortBy ?? 'createdAt']: sortDirection, _id: sortDirection } },
        { $skip: options.skip ?? 0 },
        { $limit: options.limit ?? 50 },
        {
          $lookup: {
            from: 'agents',
            localField: 'agentId',
            foreignField: '_id',
            as: 'agent',
            pipeline: [{ $project: { name: 1 } }],
          },
        },
      ]),
      WebhookModel.countDocuments(query),
    ]);
    return {
      webhooks: docs.map((doc) => this.toEntity(doc, doc.agent?.[0]?.name)),
      total,
    };
  }

  async create(data: CreateWebhookDTO): Promise<Webhook> {
    const doc = await WebhookModel.create({
      userId: data.userId,
      agentId: data.agentId,
      name: data.name,
      token: data.token,
      handler: data.handler ?? null,
    });
    return this.toEntity(doc);
  }

  async update(id: string, data: UpdateWebhookDTO): Promise<Webhook | null> {
    const updateData: Record<string, unknown> = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.enabled !== undefined) updateData.enabled = data.enabled;
    if (data.handler !== undefined) updateData.handler = data.handler;
    if (data.token !== undefined) updateData.token = data.token;
    if (data.lastTriggeredAt !== undefined) updateData.lastTriggeredAt = data.lastTriggeredAt;

    const doc = await WebhookModel.findByIdAndUpdate(id, { $set: updateData }, { returnDocument: 'after' });
    return doc ? this.toEntity(doc) : null;
  }

  async delete(options: { id?: string; agentId?: string; userId?: string }): Promise<number> {
    if (!options.id && !options.agentId && !options.userId) {
      throw new Error('WebhookRepository.delete requires id, agentId or userId');
    }
    const query: Record<string, unknown> = {};
    if (options.id) {
      if (!Types.ObjectId.isValid(options.id)) return 0;
      query._id = new Types.ObjectId(options.id);
    }
    if (options.agentId) {
      if (!Types.ObjectId.isValid(options.agentId)) return 0;
      query.agentId = new Types.ObjectId(options.agentId);
    }
    if (options.userId) {
      if (!Types.ObjectId.isValid(options.userId)) return 0;
      query.userId = new Types.ObjectId(options.userId);
    }
    const result = await WebhookModel.deleteMany(query);
    return result.deletedCount;
  }

  async count(userId: string, workspaceId?: string | null): Promise<number> {
    const query: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (workspaceId !== undefined) {
      // Webhooks inherit the workspace of their agent
      const agentIds = await AgentModel.distinct('_id', {
        userId: new Types.ObjectId(userId),
        workspaceId: workspaceId === null ? null : new Types.ObjectId(workspaceId),
      });
      query.agentId = { $in: agentIds };
    }
    return WebhookModel.countDocuments(query);
  }
}
