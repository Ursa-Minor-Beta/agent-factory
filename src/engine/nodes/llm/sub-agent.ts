import type { ExecutionOptions } from '../base.js';
import { WorkflowExecutor, subAgentOptions } from '../../executor.js';
import { RunSuspended } from '../../suspend.js';

/** RunSuspended state of a paused agent tool call */
export interface AgentToolResumeState {
  pausedRunId: string;
}
import { resolveRunOutput } from '../../../utils/node-ref.js';

/**
 * Execute a sub-agent as a tool call. With `pausedRunId`, continues that paused sub-agent run instead.
 * Throws RunSuspended when the sub-agent pauses on human nodes.
 */
export async function executeSubAgent(
  agentId: string,
  input: Record<string, unknown>,
  options: ExecutionOptions,
  nodeId: string,
  toolName: string,
  pausedRunId?: string
): Promise<unknown> {
  if (!options.agentRepo || !options.runRepo) {
    throw new Error('Tool calling requires agentRepo and runRepo in options');
  }

  if (!options.userId) {
    throw new Error('Tool calling requires userId in options');
  }

  // Check for circular call
  const callStack = options.callStack ?? new Set<string>();
  if (callStack.has(agentId)) {
    const chain = [...callStack, agentId].join(' → ');
    throw new Error(`Circular agent call detected: ${chain}`);
  }

  // Load the target agent
  const targetAgent = await options.agentRepo.findById(agentId);
  if (!targetAgent) {
    throw new Error(`Agent not found: ${agentId}`);
  }

  // Permission check - allow access to user's agents or system agents
  if (targetAgent.userId !== options.userId && !targetAgent.systemName) {
    throw new Error(`Access denied to agent: ${agentId}`);
  }

  // Create new call stack with this agent
  const newCallStack = new Set(callStack);
  newCallStack.add(agentId);

  // Execute the sub-agent - or continue its paused run
  const executor = new WorkflowExecutor(options.runRepo, options.fileRepo);
  const subOptions = subAgentOptions(options, {
    callStack: newCallStack,
    subAgentPath: [...(options.subAgentPath ?? []), nodeId, targetAgent.name],
    triggeredBy: { triggerType: 'tool_call', nodeId, toolName },
  });
  const run = pausedRunId
    ? await executor.resumeInternal(pausedRunId, subOptions)
    : await executor.executeInternal(targetAgent, input, options.userId, subOptions);

  // Human node inside the sub-agent: pause the tool call (and the LLM node) until answered
  if (run.status === 'waiting') {
    const state: AgentToolResumeState = { pausedRunId: run.id };
    throw new RunSuspended(run.waitingFor ?? [], state);
  }
  if (run.status === 'failed' || run.status === 'cancelled') {
    throw new Error(`Sub-agent ${run.status}: ${run.error ?? run.status}`);
  }

  return resolveRunOutput(run);
}
