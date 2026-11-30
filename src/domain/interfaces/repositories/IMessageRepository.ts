import { Message, CreateMessageDTO } from '../../entities/Message.js';

export interface IMessageRepository {
  findById(id: string): Promise<Message | null>;
  findBySessionId(sessionId: string, options?: {
    limit?: number;
    offset?: number;
    order?: 'asc' | 'desc';
    roles?: Array<'user' | 'assistant' | 'system'>;
    fields?: Array<keyof Message>;
  }): Promise<Message[]>;
  create(data: CreateMessageDTO): Promise<Message>;
  createMany(data: CreateMessageDTO[]): Promise<Message[]>;
  /**
   * Replace content/outcome of a run's assistant message that is still 'waiting' (run paused on human nodes).
   * Returns null if the run has no waiting message.
   */
  updateWaitingByRunId(runId: string, data: Pick<CreateMessageDTO, 'content' | 'toolCalls' | 'files' | 'status' | 'waitingFor'>): Promise<Message | null>;
  deleteBy(options: { id?: string | string[]; sessionId?: string | string[] }): Promise<number>;
  count(sessionId: string): Promise<number>;
}
