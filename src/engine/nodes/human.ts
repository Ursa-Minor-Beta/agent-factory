import type { WorkflowNode } from '../../domain/entities/Agent.js';
import type { ExecutionContext } from '../context.js';
import { BaseNode, type NodeExecutionResult, type ExecutionOptions } from './base.js';
import { interpolateAll } from './interpolate.js';

/**
 * Human node - Pauses the run until a person answers (human in the loop)
 *
 * Data config:
 *   - prompt: Question shown to the person, supports {{node:id.path}}
 *   - choices: Optional allowed answers (e.g. ["approve", "reject"])
 *
 * Outputs (from the answer):
 *   - choice: Selected choice (null when the node has no choices)
 *   - data: Free-form JSON sent with the answer
 *   - respondedBy / respondedAt
 *
 * Without an answer the node throws HumanInputRequired: the executor checkpoints the run
 * (status 'waiting') and the worker exits. POST /api/runs/:id/human-input/:nodeId resumes it
 * in a new worker, which re-runs this node with the answer in options.humanResponses.
 */

interface HumanNodeData {
  prompt?: string;
  choices?: string[];
}

/** Thrown when a human node has no answer yet - the run is paused, not failed */
export class HumanInputRequired extends Error {
  constructor(
    readonly nodeId: string,
    readonly prompt: string,
    readonly choices?: string[]
  ) {
    // Shown as the node error where the run can't be paused (sub-agents)
    super(`Human node "${nodeId}" can only pause a top-level run, not a sub-agent run`);
    this.name = 'HumanInputRequired';
  }
}

export class HumanNode extends BaseNode {
  readonly type = 'human';

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
    options: ExecutionOptions
  ): Promise<NodeExecutionResult> {
    const data = node.data as HumanNodeData;
    const response = options.humanResponses?.[node.id];

    if (!response) {
      const prompt = interpolateAll(data.prompt ?? '', { context });
      throw new HumanInputRequired(node.id, prompt, data.choices?.length ? data.choices : undefined);
    }

    const outputs: Record<string, unknown> = {
      choice: response.choice,
      data: response.data,
      respondedBy: response.respondedBy,
      respondedAt: response.respondedAt,
    };
    for (const [key, value] of Object.entries(outputs)) {
      context.setOutput(node.id, key, value);
    }
    return { outputs };
  }
}
