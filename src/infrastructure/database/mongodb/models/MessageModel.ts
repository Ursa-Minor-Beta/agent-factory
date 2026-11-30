import mongoose, { Schema, Document } from 'mongoose';
import type { MessageRole, MessageStatus, ToolCall } from '../../../../domain/entities/Message.js';
import { MESSAGE_STATUSES } from '../../../../domain/entities/Message.js';
import type { HumanInputRequest } from '../../../../domain/entities/Run.js';

export interface MessageDocument extends Document {
  _id: mongoose.Types.ObjectId;
  sessionId: mongoose.Types.ObjectId;
  runId?: mongoose.Types.ObjectId;
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  files?: string[];
  status?: MessageStatus;
  waitingFor?: HumanInputRequest[];
  createdAt: Date;
}

const toolCallSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    status: { type: String, enum: ['completed', 'failed'], required: true },
  },
  { _id: false }
);

const messageSchema = new Schema<MessageDocument>(
  {
    sessionId: {
      type: Schema.Types.ObjectId,
      ref: 'Session',
      required: true,
    },
    runId: {
      type: Schema.Types.ObjectId,
      ref: 'Run',
    },
    role: {
      type: String,
      enum: ['user', 'assistant', 'system', 'tool'],
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    toolCalls: {
      type: [toolCallSchema],
      default: undefined,
    },
    files: {
      type: [String],
      default: undefined,
    },
    status: {
      type: String,
      enum: MESSAGE_STATUSES,
      default: undefined,
    },
    waitingFor: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

messageSchema.index({ sessionId: 1, createdAt: 1 });
messageSchema.index({ runId: 1 }, { sparse: true });

export const MessageModel = mongoose.model<MessageDocument>('Message', messageSchema);
