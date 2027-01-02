/**
 * Project Hub · 双轴 Progress Graph 纯函数布局与状态派生模块
 *
 * 零 DOM 依赖，负责：
 * - 上下游连通子图计算
 * - 阻塞传导（含环检测防死循环）
 * - 状态筛选与 KPI 统计
 * - GitHub 实时状态叠加
 * - 关键词关联 Proma 活跃主会话（严格按工作区隔离）
 * - 双轴 SVG 边路由计算（水平贝塞尔 / 同列直线 / splits 凹槽 / blocks 底部绕行）
 */

import type {
  ProjectGraphBlueprint,
  ProjectGraphEdge,
  ProjectGraphEdgeType,
  ProjectGraphGithubItem,
  ProjectGraphNode,
  ProjectGraphNodeStatus,
  ProjectGraphRepoRef,
} from '@/types/personal-control-plane'

export type ProjectGraphFilter =
  | 'all'
  | 'blocker'
  | 'waiting-me'
  | 'waiting-jimmy'
  | 'in-progress'
  | 'shipped'
  | 'evo'

export interface ConnectedSubgraph {
  relatedNodeIds: Set<string>
  relatedEdgeIndices: Set<number>
}

export interface NodeRect {
  x: number
  y: number
  width: number
  height: number
}

export type SvgEdgeRouteKind =
  | 'blocks-bottom'
  | 'splits-gutter'
  | 'horizontal'
  | 'vertical'
  | 'diagonal'

export interface SvgEdgePathResult {
  d: string
  labelX: number
  labelY: number
  route: SvgEdgeRouteKind
}

export interface EffectiveNodeStatus {
  status: ProjectGraphNodeStatus
  githubMergedHint?: string
  boundItems: ProjectGraphGithubItem[]
  openGithubCount: number
  mergedGithubCount: number
  closedGithubCount: number
}

export interface GraphKpiCounts {
  waitingMe: number
  waitingJimmy: number
  inProgress: number
  shipped: number
  parked: number
  superseded: number
  total: number
}

export interface ProjectGraphSessionCandidate {
  id: string
  title: string
  workspaceId?: string
  archived?: boolean
  isDraft?: boolean
  parentSessionId?: string
  sourceDelegationId?: string
  sourceAutomationId?: string
  explorationParentSessionId?: string
  updatedAt: number
}

export interface BlueprintDocEntry {
  path: string
  nodeIds: string[]
  nodeTitles: string[]
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * 计算与指定节点直接相连的上下游节点集合与边索引集合。
 */
export function computeConnectedSubgraph(
  edges: readonly ProjectGraphEdge[],
  nodeId: string,
): ConnectedSubgraph {
  const relatedNodeIds = new Set<string>([nodeId])
  const relatedEdgeIndices = new Set<number>()

  edges.forEach((edge, idx) => {
    if (edge.from === nodeId || edge.to === nodeId) {
      relatedNodeIds.add(edge.from)
      relatedNodeIds.add(edge.to)
      relatedEdgeIndices.add(idx)
    }
  })

  return { relatedNodeIds, relatedEdgeIndices }
}

/**
 * 沿 `blocks` 边计算受上游阻塞影响的下游节点集合。
 * 支持多跳传递阻塞，使用 BFS + visited 集合防止图环导致死循环。
 * 已上线（shipped）或已替代（superseded）的源节点不再作为初始活跃阻塞源。
 */
export function computeBlockedImpactIds(
  nodes: readonly ProjectGraphNode[],
  edges: readonly ProjectGraphEdge[],
): Set<string> {
  const nodeMap = new Map<string, ProjectGraphNode>()
  for (const node of nodes) {
    nodeMap.set(node.id, node)
  }

  const blocksOut = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.type !== 'blocks') continue
    const list = blocksOut.get(edge.from)
    if (list) {
      list.push(edge.to)
    } else {
      blocksOut.set(edge.from, [edge.to])
    }
  }

  const impacted = new Set<string>()
  const queue: string[] = []

  for (const edge of edges) {
    if (edge.type !== 'blocks') continue
    const sourceNode = nodeMap.get(edge.from)
    if (sourceNode && (sourceNode.status === 'shipped' || sourceNode.status === 'superseded')) {
      continue
    }
    if (!impacted.has(edge.to)) {
      impacted.add(edge.to)
      queue.push(edge.to)
    }
  }

  let head = 0
  while (head < queue.length) {
    const current = queue[head++]!
    const targets = blocksOut.get(current)
    if (!targets) continue
    for (const next of targets) {
      if (!impacted.has(next)) {
        impacted.add(next)
        queue.push(next)
      }
    }
  }

  return impacted
}

/**
 * 计算每个受阻塞节点的直接活跃阻塞源节点列表，用于卡片上动态展示阻塞提示。
 */
export function computeDirectBlockersMap(
  nodes: readonly ProjectGraphNode[],
  edges: readonly ProjectGraphEdge[],
): Map<string, ProjectGraphNode[]> {
  const nodeMap = new Map<string, ProjectGraphNode>()
  for (const node of nodes) {
    nodeMap.set(node.id, node)
  }

  const result = new Map<string, ProjectGraphNode[]>()
  for (const edge of edges) {
    if (edge.type !== 'blocks') continue
    const src = nodeMap.get(edge.from)
    if (!src) continue
    if (src.status === 'shipped' || src.status === 'superseded') continue
    const list = result.get(edge.to)
    if (list) {
      if (!list.some((item) => item.id === src.id)) list.push(src)
    } else {
      result.set(edge.to, [src])
    }
  }

  return result
}

/**
 * 判断单个节点是否匹配指定状态筛选器。
 */
export function nodeMatchesGraphFilter(
  node: Pick<ProjectGraphNode, 'status'>,
  filter: ProjectGraphFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'blocker':
      return node.status === 'waiting-me' || node.status === 'waiting-jimmy'
    case 'waiting-me':
    case 'waiting-jimmy':
    case 'in-progress':
    case 'shipped':
      return node.status === filter
    case 'evo':
      return node.status === 'superseded' || node.status === 'parked'
  }
}

/**
 * 按筛选条件过滤进度图节点列表。
 */
export function filterGraphNodes(
  nodes: readonly ProjectGraphNode[],
  filter: ProjectGraphFilter,
): ProjectGraphNode[] {
  if (filter === 'all') return [...nodes]
  return nodes.filter((node) => nodeMatchesGraphFilter(node, filter))
}

function lookupGithubItem(
  githubItems: Record<string, ProjectGraphGithubItem>,
  kind: 'issue' | 'pr',
  number: number,
  repoCandidates: readonly string[],
): ProjectGraphGithubItem | undefined {
  for (const repo of repoCandidates) {
    const directCandidates = [
      `${repo}#${number}`,
      `${kind}:${repo}#${number}`,
      `${repo}/${kind}/${number}`,
      `${repo}#${kind}:${number}`,
    ]
    for (const key of directCandidates) {
      const hit = githubItems[key]
      if (hit && hit.number === number && hit.kind === kind) return hit
    }
  }

  const genericKeys = [`#${number}`, `${kind}#${number}`, `${kind}:${number}`]
  for (const key of genericKeys) {
    const hit = githubItems[key]
    if (hit && hit.number === number && hit.kind === kind) {
      if (repoCandidates.length === 0 || repoCandidates.includes(hit.repo)) {
        return hit
      }
    }
  }

  const allValues = Object.values(githubItems)
  for (const item of allValues) {
    if (item.number !== number || item.kind !== kind) continue
    if (repoCandidates.length === 0 || repoCandidates.includes(item.repo)) {
      return item
    }
  }

  return undefined
}

/**
 * 将蓝图节点与实时 GitHub PR / Issue 状态叠加，推导出节点有效展示状态。
 *
 * 规则：
 * - 不强行破坏 `superseded` / `parked` 节点状态。
 * - 若节点声明的所有绑定 PR 均已获取到实时状态且全部为 `MERGED`，同时所有声明的
 *   Issue 均已获取且无 `OPEN` 状态，则给出已合入提示并将有效状态叠加为 `shipped`。
 */
export function resolveNodeEffectiveStatus(
  node: ProjectGraphNode,
  githubItems?: Record<string, ProjectGraphGithubItem>,
  repos?: readonly ProjectGraphRepoRef[],
): EffectiveNodeStatus {
  if (!githubItems || Object.keys(githubItems).length === 0) {
    return {
      status: node.status,
      boundItems: [],
      openGithubCount: 0,
      mergedGithubCount: 0,
      closedGithubCount: 0,
    }
  }

  const declaredPrs = node.prs ?? []
  const declaredIssues = node.issues ?? []
  if (declaredPrs.length === 0 && declaredIssues.length === 0) {
    return {
      status: node.status,
      boundItems: [],
      openGithubCount: 0,
      mergedGithubCount: 0,
      closedGithubCount: 0,
    }
  }

  const repoCandidates: string[] = []
  if (node.githubRepoId) {
    const mappedRepo = repos?.find((ref) => ref.id === node.githubRepoId)?.github
    if (mappedRepo) repoCandidates.push(mappedRepo)
    if (!repoCandidates.includes(node.githubRepoId)) {
      repoCandidates.push(node.githubRepoId)
    }
  }

  const seenKeys = new Set<string>()
  const boundPrs: ProjectGraphGithubItem[] = []
  const boundIssues: ProjectGraphGithubItem[] = []

  for (const prNumber of declaredPrs) {
    const hit = lookupGithubItem(githubItems, 'pr', prNumber, repoCandidates)
    if (hit && !seenKeys.has(hit.key)) {
      seenKeys.add(hit.key)
      boundPrs.push(hit)
    }
  }

  for (const issueNumber of declaredIssues) {
    const hit = lookupGithubItem(githubItems, 'issue', issueNumber, repoCandidates)
    if (hit && !seenKeys.has(hit.key)) {
      seenKeys.add(hit.key)
      boundIssues.push(hit)
    }
  }

  const boundItems = [...boundPrs, ...boundIssues]
  let openGithubCount = 0
  let mergedGithubCount = 0
  let closedGithubCount = 0

  for (const item of boundItems) {
    if (item.state === 'OPEN') openGithubCount += 1
    else if (item.state === 'MERGED') mergedGithubCount += 1
    else if (item.state === 'CLOSED') closedGithubCount += 1
  }

  const allDeclaredPrsResolved = declaredPrs.length > 0 && boundPrs.length === declaredPrs.length
  const allDeclaredIssuesResolved = boundIssues.length === declaredIssues.length
  const allPrsMergedNoOpenIssue =
    allDeclaredPrsResolved &&
    allDeclaredIssuesResolved &&
    boundPrs.every((pr) => pr.state === 'MERGED') &&
    boundIssues.every((issue) => issue.state !== 'OPEN')

  if (node.status === 'superseded' || node.status === 'parked') {
    return {
      status: node.status,
      boundItems,
      openGithubCount,
      mergedGithubCount,
      closedGithubCount,
    }
  }

  if (allPrsMergedNoOpenIssue) {
    return {
      status: 'shipped',
      githubMergedHint: node.status === 'shipped' ? undefined : '绑定 PR 已全部合入',
      boundItems,
      openGithubCount,
      mergedGithubCount,
      closedGithubCount,
    }
  }

  return {
    status: node.status,
    boundItems,
    openGithubCount,
    mergedGithubCount,
    closedGithubCount,
  }
}

/**
 * 汇总进度图节点各状态 KPI 计数。
 */
export function countGraphKpis(nodes: readonly Pick<ProjectGraphNode, 'status'>[]): GraphKpiCounts {
  const counts: GraphKpiCounts = {
    waitingMe: 0,
    waitingJimmy: 0,
    inProgress: 0,
    shipped: 0,
    parked: 0,
    superseded: 0,
    total: nodes.length,
  }

  for (const node of nodes) {
    switch (node.status) {
      case 'waiting-me':
        counts.waitingMe += 1
        break
      case 'waiting-jimmy':
        counts.waitingJimmy += 1
        break
      case 'in-progress':
        counts.inProgress += 1
        break
      case 'shipped':
        counts.shipped += 1
        break
      case 'parked':
        counts.parked += 1
        break
      case 'superseded':
        counts.superseded += 1
        break
    }
  }

  return counts
}

/**
 * 按 `node.keywords` 与所属 `workspaceId` 匹配未归档主会话（大小写不敏感，按 `updatedAt` 降序）。
 */
export function matchNodeSessions<T extends ProjectGraphSessionCandidate>(
  node: Pick<ProjectGraphNode, 'keywords'>,
  sessions: readonly T[],
  workspaceId?: string | null,
): T[] {
  const keywords = (node.keywords ?? [])
    .map((keyword) => keyword.trim().toLowerCase())
    .filter((keyword) => keyword.length > 0)

  if (keywords.length === 0) return []

  const matched = sessions.filter((session) => {
    if (workspaceId && session.workspaceId !== workspaceId) return false
    if (session.archived || session.isDraft) return false
    if (session.parentSessionId || session.sourceDelegationId || session.explorationParentSessionId) {
      return false
    }
    const titleLower = (session.title ?? '').toLowerCase()
    return keywords.some((keyword) => titleLower.includes(keyword))
  })

  matched.sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
  return matched
}

/**
 * 计算两节点间 SVG 连线路径与边标签锚点坐标。
 *
 * 路由优先级：
 * 1. `blocks`：从源节点底边出发，绕行至 `bottomArcY`（主链路底部安全区）再折返接入目标底边，避免穿卡遮挡文字。
 * 2. `splits`：跨带走 `gutterY`（上下带间凹槽）圆角折线。
 * 3. 水平左→右：平滑三次贝塞尔曲线。
 * 4. 同列垂直：直接纵向线段。
 * 5. 其他跨带/斜向：平滑垂直控制点贝塞尔曲线。
 */
export function computeSvgEdgePath(
  fromRect: NodeRect,
  toRect: NodeRect,
  edgeType: ProjectGraphEdgeType,
  gutterY: number,
  bottomArcY: number,
): SvgEdgePathResult {
  const ax = fromRect.x
  const ay = fromRect.y
  const aw = fromRect.width
  const ah = fromRect.height
  const bx = toRect.x
  const by = toRect.y
  const bw = toRect.width
  const bh = toRect.height

  const acx = ax + aw / 2
  const acy = ay + ah / 2
  const bcx = bx + bw / 2
  const bcy = by + bh / 2

  if (edgeType === 'blocks') {
    const x1 = roundCoord(acx)
    const y1 = roundCoord(ay + ah)
    const dir = bcx >= acx ? 1 : -1
    const x2 = roundCoord(dir > 0 ? bx + bw * 0.28 : bx + bw * 0.72)
    const y2 = roundCoord(by + bh)
    const archY = roundCoord(Math.max(Math.max(y1, y2) + 40, bottomArcY))
    const radius = roundCoord(Math.min(36, Math.abs(x2 - x1) / 2))
    const ctrlDrop = roundCoord(Math.min(56, Math.max(24, (archY - y1) * 0.45)))
    const ctrlLift = roundCoord(Math.min(56, Math.max(24, (archY - y2) * 0.45)))
    const x1Turn = roundCoord(x1 + dir * radius)
    const x2Turn = roundCoord(x2 - dir * radius)

    const d = `M ${x1} ${y1} C ${x1} ${roundCoord(y1 + ctrlDrop)}, ${x1} ${archY}, ${x1Turn} ${archY} L ${x2Turn} ${archY} C ${x2} ${archY}, ${x2} ${roundCoord(y2 + ctrlLift)}, ${x2} ${roundCoord(y2 + 2)}`
    return {
      d,
      labelX: roundCoord((x1 + x2) / 2),
      labelY: roundCoord(archY - 1),
      route: 'blocks-bottom',
    }
  }

  if (edgeType === 'splits') {
    const x1 = roundCoord(acx)
    const y1 = roundCoord(ay + ah)
    const dir = bcx >= acx ? 1 : -1
    const x2 = roundCoord(dir > 0 ? bcx - bw * 0.32 : bcx + bw * 0.32)
    const y2 = roundCoord(by - 2)
    const gy = roundCoord(gutterY)
    const radius = roundCoord(Math.min(10, Math.abs(x2 - x1) / 2))

    if (Math.abs(x2 - x1) < 2) {
      return {
        d: `M ${x1} ${y1} L ${x2} ${y2}`,
        labelX: roundCoord(x1),
        labelY: gy,
        route: 'splits-gutter',
      }
    }

    const d = `M ${x1} ${y1} L ${x1} ${roundCoord(gy - radius)} Q ${x1} ${gy} ${roundCoord(x1 + dir * radius)} ${gy} L ${roundCoord(x2 - dir * radius)} ${gy} Q ${x2} ${gy} ${x2} ${roundCoord(gy + radius)} L ${x2} ${y2}`
    return {
      d,
      labelX: roundCoord((x1 + x2) / 2),
      labelY: gy,
      route: 'splits-gutter',
    }
  }

  if (Math.abs(bcx - acx) > Math.abs(bcy - acy) * 0.65 && bx >= ax + aw - 6) {
    const x1 = roundCoord(ax + aw)
    const y1 = roundCoord(acy)
    const x2 = roundCoord(bx - 2)
    const y2 = roundCoord(bcy)
    const dx = roundCoord(Math.max(24, (x2 - x1) * 0.45))

    return {
      d: `M ${x1} ${y1} C ${roundCoord(x1 + dx)} ${y1}, ${roundCoord(x2 - dx)} ${y2}, ${x2} ${y2}`,
      labelX: roundCoord((x1 + x2) / 2),
      labelY: roundCoord((y1 + y2) / 2),
      route: 'horizontal',
    }
  }

  if (Math.abs(bcy - acy) > 40 && Math.abs(bcx - acx) < 120) {
    const goDown = bcy > acy
    const x1 = roundCoord(acx)
    const y1 = roundCoord(goDown ? ay + ah : ay)
    const x2 = roundCoord(bcx)
    const y2 = roundCoord(goDown ? by - 2 : by + bh + 2)

    return {
      d: `M ${x1} ${y1} L ${x2} ${y2}`,
      labelX: roundCoord((x1 + x2) / 2 + 6),
      labelY: roundCoord((y1 + y2) / 2),
      route: 'vertical',
    }
  }

  const goDown = bcy >= acy
  const x1 = roundCoord(acx)
  const y1 = roundCoord(goDown ? ay + ah : ay)
  const x2 = roundCoord(bcx)
  const y2 = roundCoord(goDown ? by - 2 : by + bh + 2)
  const dy = roundCoord(Math.max(30, Math.abs(y2 - y1) * 0.45) * (goDown ? 1 : -1))

  return {
    d: `M ${x1} ${y1} C ${x1} ${roundCoord(y1 + dy)}, ${x2} ${roundCoord(y2 - dy)}, ${x2} ${y2}`,
    labelX: roundCoord((x1 + x2) / 2),
    labelY: roundCoord((y1 + y2) / 2),
    route: 'diagonal',
  }
}

/**
 * 将 `foundation` 带节点按 `(row, col)` 确定性排序。
 */
export function sortFoundationNodes(nodes: readonly ProjectGraphNode[]): ProjectGraphNode[] {
  return nodes
    .filter((node) => node.band === 'foundation')
    .slice()
    .sort((a, b) => (a.row ?? 0) - (b.row ?? 0) || (a.col ?? 0) - (b.col ?? 0))
}

/**
 * 收集蓝图全部节点引用的文档路径并去重，同时保留引用节点清单。
 */
export function collectBlueprintDocs(blueprint: ProjectGraphBlueprint): BlueprintDocEntry[] {
  const byPath = new Map<string, BlueprintDocEntry>()
  for (const node of blueprint.nodes) {
    for (const rawPath of node.docs ?? []) {
      const normalized = rawPath.trim()
      if (!normalized) continue
      const existing = byPath.get(normalized)
      if (existing) {
        if (!existing.nodeIds.includes(node.id)) {
          existing.nodeIds.push(node.id)
          existing.nodeTitles.push(node.title)
        }
      } else {
        byPath.set(normalized, {
          path: normalized,
          nodeIds: [node.id],
          nodeTitles: [node.title],
        })
      }
    }
  }
  return Array.from(byPath.values())
}
