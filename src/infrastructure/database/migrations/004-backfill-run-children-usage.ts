import type mongoose from 'mongoose';
import { RunModel } from '../mongodb/models/RunModel.js';
import type { RunUsage, TokenUsage } from '../../../engine/nodes/llm/types.js';
import type { Migration } from './types.js';

interface DescendantRun {
  _id: mongoose.Types.ObjectId;
  startedAt: Date;
  usage?: RunUsage;
}

// Walk the run tree level by level, loading only the fields we need.
// $graphLookup holds full documents in memory and exceeds the 100MB limit on large trees.
async function findDescendants(rootId: mongoose.Types.ObjectId): Promise<DescendantRun[]> {
  const descendants: DescendantRun[] = [];
  let frontier = [rootId];
  while (frontier.length > 0) {
    const children = await RunModel.find({ parentRunId: { $in: frontier } }, { _id: 1, startedAt: 1, usage: 1 })
      .lean<DescendantRun[]>();
    descendants.push(...children);
    frontier = children.map((c) => c._id);
  }
  return descendants;
}

export const migration: Migration = {
  async up() {
    // Roll up all descendants (ids + usage) into each parent run saved before roll-up existed
    const parentIds = await RunModel.distinct('parentRunId', { parentRunId: { $exists: true } });
    const cursor = RunModel.find({ _id: { $in: parentIds }, childRunIds: { $exists: false } }, { _id: 1 })
      .lean<{ _id: mongoose.Types.ObjectId }[]>()
      .cursor();
    let updated = 0;

    for await (const doc of cursor) {
      const descendants = (await findDescendants(doc._id)).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

      const inc: Record<string, number> = {};
      for (const descendant of descendants) {
        for (const [provider, tokens] of Object.entries(descendant.usage ?? {})) {
          for (const [key, value] of Object.entries(tokens as TokenUsage)) {
            if (value) {
              inc[`usage.${provider}.${key}`] = (inc[`usage.${provider}.${key}`] ?? 0) + value;
            }
          }
        }
      }

      const update: Record<string, unknown> = {
        $set: { childRunIds: descendants.map((d) => d._id) },
      };
      if (Object.keys(inc).length > 0) {
        update.$inc = inc;
      }

      await RunModel.updateOne({ _id: doc._id }, update);
      updated++;
    }

    console.log(`  Backfilled children and usage for ${updated} runs`);
  },
};
