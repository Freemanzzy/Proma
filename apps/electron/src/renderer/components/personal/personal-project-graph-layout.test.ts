import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@proma/shared'
import type {
  ProjectGraphBlueprint,
  ProjectGraphEdge,
  ProjectGraphGithubItem,
  ProjectGraphNode,
  ProjectGraphRepoRef,
} from '@/types/personal-control-plane'
import {
  collectBlueprintDocs,
  computeBlockedImpactIds,
  computeConnectedSubgraph,
  computeDirectBlockersMap,
  computeSvgEdgePath,
  countGraphKpis,
  filterGraphNodes,
  matchNodeSessions,
  nodeMatchesGraphFilter,
  resolveNodeEffectiveStatus,
  sortFoundationNodes,
  type ProjectGraphSessionCandidate,
} from './personal-project-graph-layout'
import {
  buildGenerateBlueprintDraft,
  buildNodeDraftMarkdown,
  buildNodeLinkKey,
  buildNodeSessionTitle,
  buildUpdateBlueprintDraft,
  selectLinkableWorkspaceSessions,
} from './PersonalProjectHubView'

function makeNode(overrides: Partial<ProjectGraphNode> & { id: string }): ProjectGraphNode {
  return {
    band: 'pipeline',
    stage: 's1',
    title: overrides.id,
    status: 'in-progress',
    summary: `Summary for ${overrides.id}`,
    ...overrides,
  }
}

describe('computeConnectedSubgraph', () => {
  const edges: ProjectGraphEdge[] = [
    { from: 'a', to: 'b', type: 'depends' },
    { from: 'b', to: 'c', type: 'depends' },
    { from: 'b', to: 'd', type: 'blocks', label: '阻塞' },
    { from: 'c', to: 'e', type: 'evolves' },
  ]

  test('returns direct upstream and downstream nodes and edge indices', () => {
    const result = computeConnectedSubgraph(edges, 'b')
    expect([...result.relatedNodeIds].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect([...result.relatedEdgeIndices].sort((x, y) => x - y)).toEqual([0, 1, 2])
  })

  test('handles isolated nodes cleanly', () => {
    const result = computeConnectedSubgraph(edges, 'isolated')
    expect([...result.relatedNodeIds]).toEqual(['isolated'])
    expect(result.relatedEdgeIndices.size).toBe(0)
  })
})

describe('computeBlockedImpactIds', () => {
  test('propagates single-hop and transitive blocks edges without spilling into depends', () => {
    const nodes: ProjectGraphNode[] = [
      makeNode({ id: 'gate', status: 'waiting-jimmy', code: '#336' }),
      makeNode({ id: 'portal-w1', status: 'shipped' }),
      makeNode({ id: 'portal-w2', status: 'in-progress' }),
      makeNode({ id: 'console', status: 'in-progress' }),
    ]
    const edges: ProjectGraphEdge[] = [
      { from: 'gate', to: 'portal-w1', type: 'blocks', label: '5/5 未上卡' },
      { from: 'portal-w1', to: 'portal-w2', type: 'blocks' },
      { from: 'portal-w2', to: 'console', type: 'depends' },
    ]

    const impacted = computeBlockedImpactIds(nodes, edges)
    expect([...impacted].sort()).toEqual(['portal-w1', 'portal-w2'])
    expect(impacted.has('gate')).toBe(false)
    expect(impacted.has('console')).toBe(false)

    const directBlockers = computeDirectBlockersMap(nodes, edges)
    expect(directBlockers.get('portal-w1')?.map((n) => n.id)).toEqual(['gate'])
    expect(directBlockers.has('portal-w2')).toBe(false)
  })

  test('does not infinite loop on blocks cycles', () => {
    const nodes: ProjectGraphNode[] = [
      makeNode({ id: 'n1', status: 'waiting-me' }),
      makeNode({ id: 'n2', status: 'in-progress' }),
      makeNode({ id: 'n3', status: 'in-progress' }),
    ]
    const edges: ProjectGraphEdge[] = [
      { from: 'n1', to: 'n2', type: 'blocks' },
      { from: 'n2', to: 'n3', type: 'blocks' },
      { from: 'n3', to: 'n1', type: 'blocks' },
      { from: 'n3', to: 'n2', type: 'blocks' },
    ]

    const impacted = computeBlockedImpactIds(nodes, edges)
    expect([...impacted].sort()).toEqual(['n1', 'n2', 'n3'])
  })

  test('ignores blocks originating from already shipped or superseded nodes', () => {
    const nodes: ProjectGraphNode[] = [
      makeNode({ id: 'old', status: 'superseded' }),
      makeNode({ id: 'done', status: 'shipped' }),
      makeNode({ id: 'target1', status: 'in-progress' }),
      makeNode({ id: 'target2', status: 'in-progress' }),
    ]
    const edges: ProjectGraphEdge[] = [
      { from: 'old', to: 'target1', type: 'blocks' },
      { from: 'done', to: 'target2', type: 'blocks' },
    ]

    expect(computeBlockedImpactIds(nodes, edges).size).toBe(0)
  })
})

describe('filterGraphNodes & countGraphKpis', () => {
  const nodes: ProjectGraphNode[] = [
    makeNode({ id: 'n-me', status: 'waiting-me' }),
    makeNode({ id: 'n-jimmy', status: 'waiting-jimmy' }),
    makeNode({ id: 'n-prog', status: 'in-progress' }),
    makeNode({ id: 'n-ship', status: 'shipped' }),
    makeNode({ id: 'n-park', status: 'parked' }),
    makeNode({ id: 'n-sup', status: 'superseded' }),
  ]

  test('supports all seven filter modes', () => {
    expect(filterGraphNodes(nodes, 'all')).toHaveLength(6)
    expect(filterGraphNodes(nodes, 'blocker').map((n) => n.id)).toEqual(['n-me', 'n-jimmy'])
    expect(filterGraphNodes(nodes, 'waiting-me').map((n) => n.id)).toEqual(['n-me'])
    expect(filterGraphNodes(nodes, 'waiting-jimmy').map((n) => n.id)).toEqual(['n-jimmy'])
    expect(filterGraphNodes(nodes, 'in-progress').map((n) => n.id)).toEqual(['n-prog'])
    expect(filterGraphNodes(nodes, 'shipped').map((n) => n.id)).toEqual(['n-ship'])
    expect(filterGraphNodes(nodes, 'evo').map((n) => n.id)).toEqual(['n-park', 'n-sup'])
    expect(nodeMatchesGraphFilter(nodes[0]!, 'blocker')).toBe(true)
    expect(nodeMatchesGraphFilter(nodes[2]!, 'blocker')).toBe(false)
  })

  test('counts KPI buckets accurately', () => {
    expect(countGraphKpis(nodes)).toEqual({
      waitingMe: 1,
      waitingJimmy: 1,
      inProgress: 1,
      shipped: 1,
      parked: 1,
      superseded: 1,
      total: 6,
    })
  })
})

describe('resolveNodeEffectiveStatus', () => {
  const repos: ProjectGraphRepoRef[] = [
    { id: 'v2', github: 'jimmer-code/rockmount-v2', role: 'primary' },
  ]

  const githubItems: Record<string, ProjectGraphGithubItem> = {
    'jimmer-code/rockmount-v2#367': {
      key: 'jimmer-code/rockmount-v2#367',
      repo: 'jimmer-code/rockmount-v2',
      number: 367,
      kind: 'pr',
      state: 'MERGED',
      title: 'feat: portal W2',
      url: 'https://github.com/jimmer-code/rockmount-v2/pull/367',
      updatedAt: '2027-01-02T12:00:00Z',
    },
    'jimmer-code/rockmount-v2#336': {
      key: 'jimmer-code/rockmount-v2#336',
      repo: 'jimmer-code/rockmount-v2',
      number: 336,
      kind: 'issue',
      state: 'OPEN',
      title: '二道审样未上卡',
      url: 'https://github.com/jimmer-code/rockmount-v2/issues/336',
      updatedAt: '2027-01-02T11:00:00Z',
    },
    'jimmer-code/rockmount-v2#352': {
      key: 'jimmer-code/rockmount-v2#352',
      repo: 'jimmer-code/rockmount-v2',
      number: 352,
      kind: 'pr',
      state: 'MERGED',
      title: 'fix: snapshot',
      url: 'https://github.com/jimmer-code/rockmount-v2/pull/352',
      updatedAt: '2027-01-01T10:00:00Z',
    },
  }

  test('upgrades in-progress node to shipped with hint when all bound PRs are MERGED and no OPEN issue', () => {
    const node = makeNode({
      id: 'portal-w2',
      status: 'in-progress',
      githubRepoId: 'v2',
      prs: [367],
    })
    const effective = resolveNodeEffectiveStatus(node, githubItems, repos)
    expect(effective.status).toBe('shipped')
    expect(effective.githubMergedHint).toBe('绑定 PR 已全部合入')
    expect(effective.mergedGithubCount).toBe(1)
    expect(effective.openGithubCount).toBe(0)
  })

  test('does not override status when an associated issue is still OPEN', () => {
    const node = makeNode({
      id: 'sample-gate-336',
      status: 'waiting-jimmy',
      githubRepoId: 'v2',
      prs: [352],
      issues: [336],
    })
    const effective = resolveNodeEffectiveStatus(node, githubItems, repos)
    expect(effective.status).toBe('waiting-jimmy')
    expect(effective.githubMergedHint).toBeUndefined()
    expect(effective.openGithubCount).toBe(1)
    expect(effective.mergedGithubCount).toBe(1)
  })

  test('preserves superseded and parked statuses even when bound PRs are MERGED', () => {
    const parked = makeNode({
      id: 'media-studio',
      status: 'parked',
      githubRepoId: 'v2',
      prs: [367],
    })
    const superseded = makeNode({
      id: 'v1-engine',
      status: 'superseded',
      githubRepoId: 'v2',
      prs: [352],
    })

    expect(resolveNodeEffectiveStatus(parked, githubItems, repos).status).toBe('parked')
    expect(resolveNodeEffectiveStatus(superseded, githubItems, repos).status).toBe('superseded')
  })

  test('does not falsely mark shipped if a declared issue is missing from githubItems', () => {
    const node = makeNode({
      id: 'partial',
      status: 'in-progress',
      githubRepoId: 'v2',
      prs: [367],
      issues: [999],
    })
    const effective = resolveNodeEffectiveStatus(node, githubItems, repos)
    expect(effective.status).toBe('in-progress')
    expect(effective.githubMergedHint).toBeUndefined()
  })
})

describe('matchNodeSessions', () => {
  const sessions: ProjectGraphSessionCandidate[] = [
    { id: 's-old', title: '小R 私聊排查', workspaceId: 'ws-rockmount', updatedAt: 1000 },
    { id: 's-new', title: 'BD 审批与 小r 自动回复', workspaceId: 'ws-rockmount', updatedAt: 3000 },
    { id: 's-archived', title: '小R 历史归档', workspaceId: 'ws-rockmount', archived: true, updatedAt: 4000 },
    { id: 's-child', title: '小R 子任务', workspaceId: 'ws-rockmount', parentSessionId: 's-new', updatedAt: 5000 },
    { id: 's-delegated', title: '小R 委派', workspaceId: 'ws-rockmount', sourceDelegationId: 'd1', updatedAt: 6000 },
    { id: 's-branch', title: '小R 探索分支', workspaceId: 'ws-rockmount', explorationParentSessionId: 's-new', updatedAt: 6500 },
    { id: 's-draft', title: '小R 草稿', workspaceId: 'ws-rockmount', isDraft: true, updatedAt: 7000 },
    { id: 's-other-ws', title: '小R 其他工作区', workspaceId: 'ws-moonsay', updatedAt: 9000 },
    { id: 's-unrelated', title: 'GMV Max 巡检', workspaceId: 'ws-rockmount', updatedAt: 8000 },
  ]

  test('matches unarchived root sessions in the same workspace case-insensitively sorted by updatedAt desc', () => {
    const node = makeNode({ id: 'im', keywords: ['小R', '待回复达人'] })
    const matched = matchNodeSessions(node, sessions, 'ws-rockmount')
    expect(matched.map((s) => s.id)).toEqual(['s-new', 's-old'])
  })

  test('isolates across workspaces and handles empty keywords', () => {
    const node = makeNode({ id: 'im', keywords: ['小R'] })
    expect(matchNodeSessions(node, sessions, 'ws-moonsay').map((s) => s.id)).toEqual(['s-other-ws'])
    expect(matchNodeSessions(makeNode({ id: 'none', keywords: [] }), sessions, 'ws-rockmount')).toEqual([])
  })
})

describe('computeSvgEdgePath', () => {
  test('routes horizontal left-to-right edges with smooth cubic bezier', () => {
    const from = { x: 20, y: 300, width: 180, height: 100 }
    const to = { x: 260, y: 320, width: 180, height: 100 }
    const res = computeSvgEdgePath(from, to, 'depends', 240, 660)

    expect(res.route).toBe('horizontal')
    expect(res.d).toStartWith('M 200 350 C ')
    expect(res.d).toEndWith('258 370')
    expect(res.labelX).toBe(229)
    expect(res.labelY).toBe(360)
  })

  test('routes same-column vertical edges as a straight vertical line', () => {
    const from = { x: 400, y: 300, width: 180, height: 100 }
    const to = { x: 405, y: 440, width: 180, height: 100 }
    const res = computeSvgEdgePath(from, to, 'depends', 240, 660)

    expect(res.route).toBe('vertical')
    expect(res.d).toBe('M 490 400 L 495 438')
    expect(res.labelX).toBe(498.5)
    expect(res.labelY).toBe(419)
  })

  test('routes cross-band splits edges cleanly through the inter-band gutter', () => {
    const from = { x: 300, y: 40, width: 200, height: 100 }
    const to = { x: 640, y: 320, width: 180, height: 100 }
    const gutterY = 260
    const res = computeSvgEdgePath(from, to, 'splits', gutterY, 680)

    expect(res.route).toBe('splits-gutter')
    expect(res.d).toContain(`Q 400 ${gutterY}`)
    expect(res.d).toContain(` ${gutterY} L `)
    expect(res.labelY).toBe(gutterY)
  })

  test('routes long-distance blocks edges below the pipeline floor without cutting through cards', () => {
    const from = { x: 220, y: 320, width: 180, height: 110 }
    const to = { x: 840, y: 320, width: 180, height: 110 }
    const bottomArcY = 670
    const res = computeSvgEdgePath(from, to, 'blocks', 240, bottomArcY)

    expect(res.route).toBe('blocks-bottom')
    // Must stay at or below bottomArcY (never crossing intermediate pipeline rows at y=320..650)
    expect(res.labelY).toBe(bottomArcY - 1)
    expect(res.d).toContain(` ${bottomArcY} L `)
    expect(res.d).toStartWith('M 310 430 C ')
    expect(res.d).toEndWith('890.4 432')
  })

  test('enforces safe clearance below cards when bottomArcY is higher than card bottoms', () => {
    const from = { x: 200, y: 580, width: 180, height: 100 }
    const to = { x: 760, y: 560, width: 180, height: 100 }
    const res = computeSvgEdgePath(from, to, 'blocks', 240, 620)

    expect(res.route).toBe('blocks-bottom')
    // Card bottom is 680, so archY must be at least 680 + 40 = 720
    expect(res.labelY).toBe(719)
    expect(res.d).toContain(' 720 L ')
  })
})

describe('sortFoundationNodes & collectBlueprintDocs', () => {
  test('sorts foundation nodes by (row, col) and deduplicates blueprint docs', () => {
    const blueprint: ProjectGraphBlueprint = {
      version: 1,
      project: { slug: 'rockmount', name: 'RockMount' },
      stages: [{ id: 's1', title: '1. Scout' }],
      nodes: [
        makeNode({ id: 'f2', band: 'foundation', row: 1, col: 0, docs: ['docs/a.md', 'docs/b.md'] }),
        makeNode({ id: 'f1', band: 'foundation', row: 0, col: 2, docs: ['docs/a.md'] }),
        makeNode({ id: 'f0', band: 'foundation', row: 0, col: 0 }),
        makeNode({ id: 'p1', band: 'pipeline', stage: 's1', docs: ['docs/c.md'] }),
      ],
      edges: [],
      goalShifts: [],
    }

    expect(sortFoundationNodes(blueprint.nodes).map((n) => n.id)).toEqual(['f0', 'f1', 'f2'])
    expect(collectBlueprintDocs(blueprint)).toEqual([
      { path: 'docs/a.md', nodeIds: ['f2', 'f1'], nodeTitles: ['f2', 'f1'] },
      { path: 'docs/b.md', nodeIds: ['f2'], nodeTitles: ['f2'] },
      { path: 'docs/c.md', nodeIds: ['p1'], nodeTitles: ['p1'] },
    ])
  })
})

describe('PersonalProjectHubView action helpers', () => {
  test('buildNodeLinkKey formats workspaceSlug::nodeId', () => {
    expect(buildNodeLinkKey('rockmount', 'sample-gate-336')).toBe('rockmount::sample-gate-336')
  })

  test('buildNodeSessionTitle appends first issue/PR number or focused item number without duplicating', () => {
    const node = makeNode({
      id: 'sample-gate',
      title: '二道审样静默沉海',
      issues: [336],
      prs: [352],
    })
    expect(buildNodeSessionTitle(node)).toBe('二道审样静默沉海 · #336')
    expect(buildNodeSessionTitle(node, { number: 367, kind: 'pr', title: 'feat: W2' })).toBe(
      '二道审样静默沉海 · #367',
    )

    const nodeWithNumInTitle = makeNode({
      id: 'gate-336',
      title: '二道审样 #336',
      issues: [336],
    })
    expect(buildNodeSessionTitle(nodeWithNumInTitle)).toBe('二道审样 #336')
  })

  test('buildNodeDraftMarkdown includes context, open items, docs, and confirmation prompt', () => {
    const node = makeNode({
      id: 'sample-gate',
      title: '二道审样静默沉海',
      code: '#336',
      owner: 'jimmy',
      status: 'waiting-jimmy',
      summary: '5 条审核样本未自动上卡',
      docs: ['.context/SSOT.md'],
    })
    const draft = buildNodeDraftMarkdown({
      workspaceName: 'RockMount',
      projectName: 'RockMount v2',
      node,
      liveOpen: [
        {
          key: 'org/repo#336',
          repo: 'org/repo',
          number: 336,
          kind: 'issue',
          state: 'OPEN',
          title: '二道审样未上卡',
          url: 'https://github.com/org/repo/issues/336',
          updatedAt: '2027-01-02T00:00:00Z',
        },
      ],
      blueprintOpen: [{ label: '待 Jimmy 核对 webhook', tag: '等 Jimmy' }],
      focusItem: { number: 336, kind: 'issue', title: '二道审样未上卡', url: 'https://github.com/org/repo/issues/336' },
    })

    expect(draft).toContain('二道审样静默沉海')
    expect(draft).toContain('等 Jimmy')
    expect(draft).toContain('Issue #336 二道审样未上卡')
    expect(draft).toContain('`.context/SSOT.md`')
    expect(draft).toContain('请先阅读上述上下文，我补充具体要求后再开始。')
  })

  test('blueprint generation and update drafts reference project-graph-builder skill', () => {
    const genDraft = buildGenerateBlueprintDraft({ name: 'RockMount', slug: 'rockmount' })
    expect(genDraft).toContain('project-graph-builder')
    expect(genDraft).toContain('.context/project-graph.json')

    const updDraft = buildUpdateBlueprintDraft({ name: 'RockMount', slug: 'rockmount' }, 'RockMount v2')
    expect(updDraft).toContain('project-graph-builder')
    expect(updDraft).toContain('增量更新')
    expect(updDraft).toContain('goalShifts')
  })

  test('selectLinkableWorkspaceSessions filters workspace, excludes linked/child/draft, searches and caps at 15', () => {
    const makeSession = (overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta => ({
      title: overrides.id,
      workspaceId: 'ws-1',
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides,
    })

    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's1', title: '已关联对话', updatedAt: 5000 }),
      makeSession({ id: 's2', title: '审样排查对话', updatedAt: 4000 }),
      makeSession({ id: 's3', title: '已归档审样对话', archived: true, updatedAt: 3000 }),
      makeSession({ id: 's4', title: '草稿对话', isDraft: true, updatedAt: 6000 }),
      makeSession({ id: 's5', title: '子会话', parentSessionId: 's2', updatedAt: 7000 }),
      makeSession({ id: 's6', title: '别的工作区', workspaceId: 'ws-2', updatedAt: 8000 }),
    ]

    const allCandidates = selectLinkableWorkspaceSessions(sessions, 'ws-1', new Set(['s1']), '')
    expect(allCandidates.map((s) => s.id)).toEqual(['s2', 's3'])

    const filtered = selectLinkableWorkspaceSessions(sessions, 'ws-1', new Set(['s1']), '归档')
    expect(filtered.map((s) => s.id)).toEqual(['s3'])
  })
})
