import type { WorkflowNode } from '../../domain/entities/Agent.js';
import type { ExecutionContext } from '../context.js';
import { BaseNode, type NodeExecutionResult, type ExecutionOptions } from './base.js';
import { interpolateAll } from './interpolate.js';
import { RunSuspended, humanRequestId } from '../suspend.js';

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
 * Without an answer the node throws RunSuspended with its request: the executor checkpoints the run
 * (status 'waiting'); inside a sub-agent the pause propagates up to the top-level run.
 * POST /api/runs/:topLevelRunId/human-input/:requestId resumes the run, and this node runs again
 * with the answer in options.humanResponses.
 */

interface HumanNodeData {
  prompt?: string;
  choices?: string[];
}

export class HumanNode extends BaseNode {
  readonly type = 'human';

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
    options: ExecutionOptions
  ): Promise<NodeExecutionResult> {
    if (!options.currentRunId) {
      throw new Error('Human node requires a run');
    }
    const data = node.data as HumanNodeData;
    const requestId = humanRequestId(options.currentRunId, node.id);
    const response = options.humanResponses?.[requestId];

    if (!response) {
      throw new RunSuspended([{
        id: requestId,
        runId: options.currentRunId,
        nodeId: node.id,
        path: [...(options.subAgentPath ?? []), node.id],
        prompt: interpolateAll(data.prompt ?? '', { context }),
        ...(data.choices?.length && { choices: data.choices }),
        requestedAt: new Date(),
      }]);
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
