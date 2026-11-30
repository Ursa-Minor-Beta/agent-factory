export const NODE_TYPES = ['input', 'output', 'llm', 'http', 'js', 'agent', 'branch', 'memory-store', 'memory-search', 'memory-update', 'memory-delete', 'human'] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export interface WorkflowNode {
  id: string;
  type: NodeType;
  data: Record<string, unknown>;
  /** Ordering-only dependencies: node ids that must finish (or be skipped) before this node runs */
  runAfter?: string[];
  /** Disabled nodes are skipped at runtime (dependents are skipped too) */
  disabled?: boolean;
}

export interface AgentSettings {
  /**
   * Store only statuses in run records: no input/output/state/files/error details,
   * errors are recorded as 'error'. Applies to this agent's runs and all child runs.
   */
  minimalRunLogging?: boolean;
}

export interface NodePosition {
  x: number;
  y: number;
}

export interface EditorData {
  nodePositions?: Record<string, NodePosition>;
  [key: string]: unknown;
}

/** Outgoing reference from an agent workflow (computed on save) */
export interface AgentReference {
  kind: 'agent-node' | 'agent-tool' | 'builtin-tool';
  /** Workflow node that holds the reference */
  nodeId: string;
  /** Static target agent id (agent-node / agent-tool) */
  targetAgentId?: string;
  /** Tool name (agent-tool / builtin-tool) */
  toolName?: string;
  /** Target agent id is templated and resolved at runtime */
  dynamic?: boolean;
}

/** Lightweight agent projection used for graph building */
export interface AgentGraphItem {
  id: string;
  name: string;
  workspaceId?: string;
  workspaceName?: string;
  references?: AgentReference[];
}

export interface Agent {
  id: string;
  userId: string;
  name: string;
  description: string;
  nodes: WorkflowNode[];
  /** UI editor metadata (node positions, viewport, etc.) */
  editorData?: EditorData;
  settings?: AgentSettings;
  /** Workspace identifier - groups agents into workspaces */
  workspaceId?: string;
  /** Outgoing references to other agents / builtin tools, derived from nodes on save */
  references?: AgentReference[];
  /** System agent identifier - used by seeding to find/update system agents */
  systemName?: string;
  /** Default agent identifier - used by seeding to find/update default agents */
  defaultName?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateAgentDTO {
  userId: string;
  name: string;
  description?: string;
  nodes?: WorkflowNode[];
  editorData?: EditorData;
  settings?: AgentSettings;
  workspaceId?: string;
  systemName?: string;
  defaultName?: string;
}

export interface UpdateAgentDTO {
  name?: string;
  description?: string;
  nodes?: WorkflowNode[];
  editorData?: EditorData;
  settings?: AgentSettings;
  workspaceId?: string | null;
}

export interface AgentQueryOptions {
  // Filters
  id?: string;
  name?: string; // contains (case-insensitive)
  description?: string; // contains (case-insensitive)
  workspaceId?: string | null; // filter by workspace, null = no workspace
  createdAfter?: Date;
  createdBefore?: Date;

  // Sorting
  sortBy?: 'name' | 'createdAt' | 'updatedAt';
  sortOrder?: 'asc' | 'desc';

  // Pagination
  skip?: number;
  limit?: number;
}

/** GitHub sync info for agent list items */
export interface AgentGitHubInfo {
  /** GitHub repository (e.g., "owner/repo") */
  repository: string;
  /** GitHub file path */
  path: string;
  /** ID of the root agent if this is a subagent (found via agentIdMap), undefined if this is the root */
  rootId?: string;
}

/** Agent list item - excludes nodes for performance, includes workspace name and GitHub info */
export type AgentListItem = Omit<Agent, 'nodes'> & {
  workspaceName?: string;
  /** GitHub sync info if linked */
  github?: AgentGitHubInfo;
  /** Number of nodes in the agent workflow */
  nodesCount?: number;
};

/** Agent with full details including GitHub info */
export type AgentWithDetails = Agent & {
  workspaceName?: string;
  /** GitHub sync info if linked */
  github?: AgentGitHubInfo;
};

export interface AgentListResult {
  agents: AgentListItem[];
  total: number;
}

export interface AgentVersion extends Omit<Agent, 'id'> {
  id: string;
  /** Reference to the current agent */
  agentIdRef: string;
}

export interface AgentVersionListResult {
  versions: AgentVersion[];
  total: number;
}
