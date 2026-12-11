import mongoose from 'mongoose';
import { MessageModel, MessageDocument } from '../models/MessageModel.js';
import type { IMessageRepository } from '../../../../domain/interfaces/repositories/IMessageRepository.js';
import type { Message, CreateMessageDTO } from '../../../../domain/entities/Message.js';

export class MongoMessageRepository implements IMessageRepository {
  private toEntity(doc: MessageDocument): Message {
    return {
      id: doc._id.toString(),
      sessionId: doc.sessionId.toString(),
      runId: doc.runId?.toString(),
      role: doc.role,
      content: doc.content,
      toolCalls: doc.toolCalls,
      files: doc.files,
      status: doc.status,
      waitingFor: doc.waitingFor,
      createdAt: doc.createdAt,
    };
  }

  async findById(id: string): Promise<Message | null> {
    const doc = await MessageModel.findById(id);
    return doc ? this.toEntity(doc) : null;
  }

  async findBySessionId(
    sessionId: string,
    options?: {
      limit?: number;
      offset?: number;
      order?: 'asc' | 'desc';
      roles?: Array<'user' | 'assistant' | 'system'>;
      fields?: Array<keyof Message>;
    }
  ): Promise<Message[]> {
    const sortOrder = options?.order === 'desc' ? -1 : 1;

    const query: Record<string, unknown> = { sessionId };
    if (options?.roles?.length) {
      query.role = { $in: options.roles };
    }

    // Build projection - always include _id and sessionId for toEntity
    let projection: Record<string, 1> | undefined;
    if (options?.fields?.length) {
      projection = { _id: 1, sessionId: 1 };
      for (const field of options.fields) {
        if (field !== 'id' && field !== 'sessionId') {
          projection[field] = 1;
        }
      }
    }

    const cursor = MessageModel.find(query)
      .sort({ createdAt: sortOrder })
      .skip(options?.offset ?? 0)
      .limit(options?.limit ?? 100);

    if (projection) {
      cursor.select(projection);
    }

    const docs = await cursor;
    return docs.map((doc) => this.toEntity(doc));
  }

  async create(data: CreateMessageDTO): Promise<Message> {
    const doc = await MessageModel.create({
      sessionId: data.sessionId,
      runId: data.runId,
      role: data.role,
      content: data.content,
      toolCalls: data.toolCalls,
      files: data.files,
      status: data.status,
      waitingFor: data.waitingFor,
    });
    return this.toEntity(doc);
  }

  async updateWaitingByRunId(
    runId: string,
    data: Pick<CreateMessageDTO, 'content' | 'toolCalls' | 'files' | 'status' | 'waitingFor'>
  ): Promise<Message | null> {
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    for (const key of ['content', 'toolCalls', 'files', 'status', 'waitingFor'] as const) {
      if (data[key] === undefined) unset[key] = 1;
      else set[key] = data[key];
    }
    const doc = await MessageModel.findOneAndUpdate(
      { runId: new mongoose.Types.ObjectId(runId), role: 'assistant', status: 'waiting' },
      { $set: set, $unset: unset },
      { returnDocument: 'after' }
    );
    return doc ? this.toEntity(doc) : null;
  }

  async createMany(data: CreateMessageDTO[]): Promise<Message[]> {
    const docs = await MessageModel.insertMany(
      data.map((d) => ({
        sessionId: d.sessionId,
        runId: d.runId,
        role: d.role,
        content: d.content,
        toolCalls: d.toolCalls,
        files: d.files,
        status: d.status,
      }))
    );
    return docs.map((doc) => this.toEntity(doc as unknown as MessageDocument));
  }

  async deleteBy(options: { id?: string | string[]; sessionId?: string | string[] }): Promise<number> {
    const query: Record<string, unknown> = {};

    if (options.id) {
      query._id = Array.isArray(options.id)
        ? { $in: options.id.map((idStr) => new mongoose.Types.ObjectId(idStr)) }
        : new mongoose.Types.ObjectId(options.id);
    }

    if (options.sessionId) {
      query.sessionId = Array.isArray(options.sessionId)
        ? { $in: options.sessionId }
        : options.sessionId;
    }

    return (await MessageModel.deleteMany(query)).deletedCount ?? 0;
  }

  async count(sessionId: string): Promise<number> {
    return MessageModel.countDocuments({ sessionId });
  }
}
