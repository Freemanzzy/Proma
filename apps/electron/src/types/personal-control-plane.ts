/**
 * Proma 个人版 · 控制面（FTS5 全文检索、收件箱、T3 监视快照、项目进度图）共享类型与 IPC 常量
 *
 * 原则：
 * - 所有索引与状态独立存储（personal-search.sqlite / personal-control-plane.json），不修改上游会话 JSONL。
 * - 不向任何活跃会话 system prompt 或历史注入动态状态，保护提示缓存前缀。
 */

export const PERSONAL_CONTROL_PLANE_CHANNELS = {
  searchSessionsFts: 'personal-control-plane:search-sessions-fts',
  rebuildSearchIndex: 'personal-control-plane:rebuild-search-index',
  getT3WatchSnapshot: 'personal-control-plane:get-t3-watch-snapshot',
  getProjectGraph: 'personal-control-plane:get-project-graph',
  getControlPlaneState: 'personal-control-plane:get-state',
  updateControlPlaneState: 'personal-control-plane:update-state',
} as const

// ── SQLite FTS5 全文搜索 ──

export interface PersonalSearchQuery {
  query: string
  workspaceId?: string
  includeArchived?: boolean
  hideAutomations?: boolean
  rootOnly?: boolean
  limit?: number
}

export interface PersonalSearchHit {
  sessionId: string
  sessionTitle: string
  workspaceId?: string
  parentSessionId?: string
  sourceAutomationId?: string
  archived?: boolean
  updatedAt: number
  messageId?: string
  role?: 'user' | 'assistant' | 'title'
  snippet: string
  matchStart: number
  matchLength: number
}

export interface PersonalSearchResponse {
  hits: PersonalSearchHit[]
  totalIndexedMessages: number
  indexedSessions: number
  indexState: 'ready' | 'indexing' | 'rebuilding'
  elapsedMs: number
}

export interface PersonalSearchRebuildResult {
  ok: true
  indexedSessions: number
  indexedMessages: number
  elapsedMs: number
}

// ── T3 Watch 只读快照 ──

export interface PersonalT3WatchItem {
  threadId: string
  parentSessionId: string
  title: string
  status?: string
  activeRunId?: string | null
  pendingRequestCount?: number
  note?: string
  branch?: string
  worktreePath?: string
  registeredAt: number
  updatedAt?: number
}

export interface PersonalT3WatchSnapshot {
  watches: PersonalT3WatchItem[]
  updatedAt: number
}

// ── 控制面持久化状态（已阅 / Pin） ──

export interface PersonalControlPlaneState {
  version: 1
  dismissedReviewKeys: Record<string, number>
  pinnedSessionIds: string[]
  /** 节点手动关联会话（key 格式：`${workspaceSlug}::${nodeId}`，可选以兼容旧版 v1 状态文件） */
  linkedNodeSessions?: Record<string, string[]>
}

export type PersonalControlPlaneUpdateInput =
  | { action: 'dismiss-review'; key: string }
  | { action: 'restore-review'; key: string }
  | { action: 'toggle-pin-session'; key: string }
  | { action: 'link-node-session'; nodeKey: string; sessionId: string }
  | { action: 'unlink-node-session'; nodeKey: string; sessionId: string }

// ── 项目进度图（薄声明蓝图 + 实时叠加） ──

export type ProjectGraphNodeStatus =
  | 'waiting-me'
  | 'waiting-jimmy'
  | 'in-progress'
  | 'shipped'
  | 'parked'
  | 'superseded'

export type ProjectGraphEdgeType = 'depends' | 'blocks' | 'replaces' | 'evolves' | 'splits'

export interface ProjectGraphStage {
  id: string
  title: string
  subtitle?: string
}

export interface ProjectGraphLinkItem {
  label: string
  url?: string
  tag?: string
}

export interface ProjectGraphNode {
  id: string
  band: 'foundation' | 'pipeline'
  stage?: string
  col?: number
  row?: number
  kind?: 'milestone' | 'task' | 'blocker'
  title: string
  code?: string
  owner?: string
  status: ProjectGraphNodeStatus
  summary: string
  githubRepoId?: string
  issues?: number[]
  prs?: number[]
  openItems?: ProjectGraphLinkItem[]
  shippedItems?: ProjectGraphLinkItem[]
  docs?: string[]
  keywords?: string[]
}

export interface ProjectGraphEdge {
  from: string
  to: string
  type: ProjectGraphEdgeType
  label?: string
}

export interface ProjectGraphGoalShift {
  date: string
  node: string
  tag: string
  title: string
  reason: string
}

export interface ProjectGraphRepoRef {
  id: string
  github: string
  role?: string
}

export interface ProjectGraphBlueprint {
  version: 1
  project: {
    slug: string
    name: string
    snapshotAt?: string
    repos?: ProjectGraphRepoRef[]
  }
  stages: ProjectGraphStage[]
  nodes: ProjectGraphNode[]
  edges: ProjectGraphEdge[]
  goalShifts: ProjectGraphGoalShift[]
}

export interface ProjectGraphGithubItem {
  key: string
  repo: string
  number: number
  kind: 'issue' | 'pr'
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  title: string
  url: string
  updatedAt: string
}

export interface PersonalProjectGraphRequest {
  workspaceSlug: string
  refreshRemote?: boolean
}

export interface PersonalProjectGraphResponse {
  exists: boolean
  workspaceSlug: string
  blueprint?: ProjectGraphBlueprint
  githubItems?: Record<string, ProjectGraphGithubItem>
  t3Watches?: PersonalT3WatchItem[]
  fetchedAt?: number
  remoteError?: string
  error?: string
}
