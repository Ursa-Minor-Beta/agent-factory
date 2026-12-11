import type { WorkflowNode } from '../../domain/entities/Agent.js';
import type { ExecutionContext } from '../context.js';
import { BaseNode, type NodeExecutionResult, type ExecutionOptions } from './base.js';
import type { Run } from '../../domain/entities/Run.js';
import { WorkflowExecutor, subAgentOptions } from '../executor.js';
import { RunSuspended } from '../suspend.js';
import { resolveRunOutput } from '../../utils/node-ref.js';
import { interpolate, interpolateDeep } from './interpolate.js';
import { extractAndStoreFiles } from './file-helper.js';

interface AgentNodeData {
  agentId: string;
  // Field templates, e.g., { query: "{{node:http-1.response}}" },
  // or an array / template resolving to an array to run once per item
  inputs?: Record<string, unknown> | unknown[] | string;
  continueOnError?: boolean;
}

/** Outcome of one sub-agent run (item) - kept in the resume state while a later item is paused */
interface ItemResult {
  run: { id: string; status: string; error: string | null; files?: string[] } | null;
  output: Record<string, unknown> | null;
  error: string | null;
}

/** Saved when a sub-agent run pauses on human nodes: finished items + the paused run */
interface AgentNodeResumeState {
  results: ItemResult[];
  pausedRunId: string;
}

interface InputFieldDef {
  type?: string;
  required?: boolean;
  default?: unknown;
}

/**
 * Agent node - Execute another agent as a sub-workflow
 *
 * Data config:
 *   - agentId: ID of the agent to execute
 *   - inputs: Values for the target agent's input schema fields, e.g., { query: "{{node:http-1.response}}" }
 *
 * A human node inside the sub-agent pauses this node (and the whole run) until it is answered.
 */
export class AgentNode extends BaseNode {
  readonly type = 'agent';

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
    options: ExecutionOptions
  ): Promise<NodeExecutionResult> {
    const data = node.data as unknown as AgentNodeData;

    if (!data.agentId) {
      throw new Error('Agent node requires agentId in data');
    }

    // agentId may be a template, e.g. "{{node:js-1.output}}"
    const agentId = interpolate(data.agentId, { context }).trim();
    if (!/^[0-9a-f]{24}$/i.test(agentId)) {
      throw new Error(`Invalid agentId: "${agentId}"`);
    }

    if (!options.agentRepo || !options.runRepo) {
      throw new Error('Agent node requires agentRepo and runRepo in options');
    }

    if (!options.userId) {
      throw new Error('Agent node requires userId in options');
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

    // Permission check - agent must belong to same user
    if (targetAgent.userId !== options.userId) {
      throw new Error(`Access denied to agent: ${agentId}`);
    }

    // Create new call stack with this agent
    const newCallStack = new Set(callStack);
    newCallStack.add(agentId);

    // Build sub-agent input(s) from field templates.
    // An array (literal or template resolving to an array) runs the agent once per item.
    const resolvedInputs = interpolateDeep(data.inputs ?? {}, { context });
    const isBatch = Array.isArray(resolvedInputs);
    const items = (isBatch ? resolvedInputs : [resolvedInputs]) as unknown[];

    // Validate every item against the target input schema before running anything
    const inputNode = targetAgent.nodes.find((n) => n.type === 'input');
    const schema = (inputNode?.data.schema as Record<string, InputFieldDef> | undefined) ?? {};

    items.forEach((item, index) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`Input${isBatch ? ` item ${index}` : ''} for agent ${targetAgent.name} must be an object`);
      }
      const missingFields = Object.entries(schema)
        .filter(([key, def]) => def?.required && def.default === undefined && (item as Record<string, unknown>)[key] === undefined)
        .map(([key]) => key);
      if (missingFields.length > 0) {
        throw new Error(`Missing required input fields${isBatch ? ` in item ${index}` : ''} for agent ${targetAgent.name}: ${missingFields.join(', ')}`);
      }
    });

    // Execute the sub-agent for each item sequentially. A paused item (human node inside the
    // sub-agent) pauses this node; on resume finished items are kept and the paused run continues
    const resume = options.resumeState as AgentNodeResumeState | undefined;
    const executor = new WorkflowExecutor(options.runRepo, options.fileRepo);
    const subOptions = subAgentOptions(options, {
      callStack: newCallStack,
      subAgentPath: [...(options.subAgentPath ?? []), node.id, targetAgent.name],
      triggeredBy: { triggerType: 'agent_node', nodeId: node.id },
    });
    const results: ItemResult[] = [...(resume?.results ?? [])];

    for (let index = results.length; index < items.length; index++) {
      const subInput = items[index] as Record<string, unknown>;
      let run: Run;
      try {
        run = resume?.pausedRunId && index === resume.results.length
          ? await executor.resumeInternal(resume.pausedRunId, subOptions)
          : await executor.executeInternal(targetAgent, subInput, options.userId, subOptions);
      }
      catch (error) {
        // Errors thrown before a run exists (e.g. invalid sub-agent workflow)
        if (!data.continueOnError) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        results.push({ run: null, output: null, error: `Sub-agent failed${isBatch ? ` on item ${index}` : ''}: ${message}` });
        continue;
      }

      if (run.status === 'waiting') {
        const state: AgentNodeResumeState = { results, pausedRunId: run.id };
        throw new RunSuspended(run.waitingFor ?? [], state);
      }

      const runRef = { id: run.id, status: run.status, error: run.error ?? null, files: run.files };
      if (run.status === 'failed' || run.status === 'cancelled') {
        const message = `Sub-agent ${run.status}${isBatch ? ` on item ${index}` : ''}: ${run.error ?? run.status}`;
        // With continueOnError, record the failure and keep going instead of failing the workflow
        if (!data.continueOnError) {
          throw new Error(message);
        }
        results.push({ run: runRef, output: null, error: message });
      }
      else {
        // Resolve nodeRef references to actual values for downstream nodes
        results.push({ run: runRef, output: resolveRunOutput(run), error: null });
      }
    }

    // Child runs are stored separately (linked via parentRunId); only expose a reference here
    const runRefs = results.map(({ run }) => (run ? { id: run.id, status: run.status, error: run.error } : null));
    const resolvedOutputs = results.map(({ output }) => output);
    const errors = results.map(({ error }) => error);
    const outputs: Record<string, unknown> = isBatch
      ? { output: resolvedOutputs, run: runRefs }
      : { output: resolvedOutputs[0], run: runRefs[0] };
    if (data.continueOnError) {
      outputs['error'] = isBatch ? errors : errors[0];
    }

    // Extract files from output, store in context with temp refs
    const { cleanedOutput, fileRefs } = extractAndStoreFiles(outputs, node.id, context);

    context.setOutput(node.id, 'output', (cleanedOutput as Record<string, unknown>).output);
    context.setOutput(node.id, 'run', (cleanedOutput as Record<string, unknown>).run);
    if (data.continueOnError) {
      context.setOutput(node.id, 'error', outputs['error']);
    }

    // Propagate files from sub-agent runs
    const allFileRefs = [...fileRefs];
    for (const { run, output } of results) {
      if (run?.files?.length && output !== null) {
        allFileRefs.push(...run.files);
      }
    }

    return {
      outputs: cleanedOutput as Record<string, unknown>,
      files: allFileRefs.length > 0 ? allFileRefs : undefined,
    };
  }
}
