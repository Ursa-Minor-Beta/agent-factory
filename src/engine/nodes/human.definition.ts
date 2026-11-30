import type { NodeDefinitionRaw } from './definition.types.js';

export const HUMAN_NODE_DEFINITION: NodeDefinitionRaw = {
  type: 'human',
  description: 'Human in the loop. Pauses the run until a person answers (approval, choice or free-form data), then continues with the answer as output. Works only in top-level agents, not in sub-agents.',
  statusText: 'Waiting for human input...',
  inputs: ['prompt'],
  outputs: ['choice', 'data', 'respondedBy', 'respondedAt'],
  options: [
    {
      name: 'prompt',
      type: 'text',
      required: true,
      description: 'Question shown to the person. Supports {{node:id.path}} syntax.',
    },
    {
      name: 'choices',
      type: 'object',
      description: 'Optional array of allowed answers, e.g. ["approve", "reject"]. When set, the answer must pick one.',
    },
  ],
  features: [
    'Run status becomes "waiting" with the request in run.waitingFor; the run is checkpointed and holds no worker while waiting',
    'Answer via POST /api/runs/:id/human-input/:nodeId with { choice?, data? } - the run resumes from the checkpoint',
    'Nodes that do not depend on the human node keep running before the run pauses',
    'Use a branch node on {{node:<id>.choice}} to route approve/reject paths',
    'Only top-level agents can pause - a human node inside a sub-agent fails',
  ],
  examples: [
    {
      name: 'Approval gate',
      description: 'Ask a person to approve an LLM draft before sending it',
      id: 'approve-1',
      type: 'human',
      data: {
        prompt: 'Send this reply to the customer?\n\n{{node:draft.text}}',
        choices: ['approve', 'reject'],
      },
    },
  ],
};
