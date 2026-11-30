import type { HumanInputRequest } from './Run.js';

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';
// Outcome of the run behind an assistant message; 'failed' - content is the error message,
// 'waiting' - run paused on human nodes (content is the prompt), replaced when the run finishes
export type MessageStatus = 'completed' | 'failed' | 'cancelled' | 'waiting';
export const MESSAGE_STATUSES = ['completed', 'failed', 'cancelled', 'waiting'] as const satisfies readonly MessageStatus[];

export interface ToolCall {
  id: string;
  name: string;
  status: 'completed' | 'failed';
}

export interface Message {
  id: string;
  sessionId: string;
  runId?: string;
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  files?: string[]; // Format: "inner:<fileId>:<fieldName>"
  status?: MessageStatus; // Assistant messages only
  waitingFor?: HumanInputRequest[]; // status 'waiting' only
  createdAt: Date;
}

export interface CreateMessageDTO {
  sessionId: string;
  runId?: string;
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  files?: string[];
  status?: MessageStatus;
  waitingFor?: HumanInputRequest[];
}
