import mongoose, { Schema, Document } from 'mongoose';
import type { RunStatus, NodeState, RunTrigger, HumanInputRequest } from '../../../../domain/entities/Run.js';
import { RUN_TRIGGER_TYPES, RUN_STATUSES, NODE_STATUSES } from '../../../../domain/entities/Run.js';
import type { RunUsage } from '../../../../engine/nodes/llm/types.js';
import { NODE_TYPES } from '../../../../domain/entities/Agent.js';

export interface RunDocument extends Document {
  _id: mongoose.Types.ObjectId;
  agentId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  files?: string[];
  status: RunStatus;
  nodeStates: Map<string, NodeState>;
  error: string | null;
  startedAt: Date;
  completedAt: Date | null;
  sessionId?: string;
  // Parent-child relationship
  parentRunId?: mongoose.Types.ObjectId;
  // All descendants (children, grandchildren, ...), rolled up when each child finishes
  childRunIds?: mongoose.Types.ObjectId[];
  triggeredBy?: RunTrigger;
  // Cumulative LLM usage by provider, including all descendants
  usage?: RunUsage;
  // Human nodes waiting for an answer (status 'waiting' only)
  waitingFor?: HumanInputRequest[];
  // Serialized RunCheckpoint of a waiting run - removed once the run finishes
  checkpoint?: string;
}

const nodeStateSchema = new Schema(
  {
    nodeType: { type: String, enum: NODE_TYPES },
    providerConfig: {
      type: new Schema({ id: String, name: String }, { _id: false }),
      default: undefined,
    },
    status: {
      type: String,
      enum: NODE_STATUSES,
      default: 'pending',
    },
    input: { type: Schema.Types.Mixed },
    output: { type: Schema.Types.Mixed },
    state: { type: Schema.Types.Mixed },
    files: { type: [String], default: undefined },
    error: { type: String, default: null },
    errorDetails: { type: Schema.Types.Mixed },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { _id: false }
);

const runSchema = new Schema<RunDocument>(
  {
    agentId: {
      type: Schema.Types.ObjectId,
      ref: 'Agent',
      required: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    input: {
      type: Schema.Types.Mixed,
      required: true,
    },
    output: {
      type: Schema.Types.Mixed,
      default: null,
    },
    files: {
      type: [String],
      default: undefined,
    },
    status: {
      type: String,
      enum: RUN_STATUSES,
      default: 'pending',
    },
    nodeStates: {
      type: Map,
      of: nodeStateSchema,
      default: new Map(),
    },
    error: {
      type: String,
      default: null,
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    sessionId: {
      type: String,
      default: undefined,
      index: true,
    },
    // Parent-child relationship
    parentRunId: {
      type: Schema.Types.ObjectId,
      ref: 'Run',
      default: undefined,
      index: true,
    },
    childRunIds: {
      type: [Schema.Types.ObjectId],
      default: undefined,
    },
    triggeredBy: {
      // Use nested object with explicit type definitions
      // 'type' field renamed to avoid Mongoose keyword conflict
      triggerType: {
        type: String,
        enum: RUN_TRIGGER_TYPES,
      },
      nodeId: { type: String },
      toolName: { type: String },
      sessionId: { type: String },
      scheduleId: { type: String },
      scheduledFor: { type: Date },
      webhookId: { type: String },
    },
    // Cumulative LLM usage by provider, including all descendants
    usage: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    waitingFor: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    // Not selected by default - only read when resuming
    checkpoint: {
      type: String,
      default: undefined,
      select: false,
    },
  },
  {
    timestamps: false,
  }
);

runSchema.index({ agentId: 1, startedAt: -1 });
runSchema.index({ userId: 1, startedAt: -1 });
runSchema.index({ status: 1 });
runSchema.index({ parentRunId: 1, startedAt: -1 });
runSchema.index({ 'triggeredBy.scheduleId': 1, startedAt: -1 }, { sparse: true });

export const RunModel = mongoose.model<RunDocument>('Run', runSchema);
