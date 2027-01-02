import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import type { PersonalT3WatchItem } from '../../../types/personal-control-plane'
import {
  buildPersonalInboxGroups,
  buildPinnedInboxItems,
  computeInboxBadgeCount,
  countPendingRequestsBySession,
  isT3WatchActive,
  type InboxSessionIndicatorStatus,
} from './personal-inbox-model'

const WORKSPACES: AgentWorkspace[] = [
  { id: 'ws-a', name: 'RockMount', slug: 'rockmount', createdAt: 1, updatedAt: 1 },
  { id: 'ws-b', name: 'Proma', slug: 'proma-personal', createdAt: 1, updatedAt: 1 },
]

function makeSession(overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
  return {
    title: `会话 ${overrides.id}`,
    workspaceId: 'ws-a',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function makeWatch(overrides: Partial<PersonalT3WatchItem> & { threadId: string; parentSessionId: string }): PersonalT3WatchItem {
  return {
    title: `T3 ${overrides.threadId}`,
    status: 'running',
    activeRunId: 'run-1',
    pendingRequestCount: 0,
    registeredAt: 1500,
    ...overrides,
  }
}

describe('personal-inbox-model', () => {
  test('四带优先级：blocked > running > readyForReview，idle 与归档不进入主分组', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-blocked', updatedAt: 5000, completedButUnconfirmed: true }),
      makeSession({ id: 's-running', updatedAt: 4000, completedButUnconfirmed: true }),
      makeSession({ id: 's-review', updatedAt: 3000, completedButUnconfirmed: true }),
      makeSession({ id: 's-idle', updatedAt: 2500 }),
      makeSession({ id: 's-archived', updatedAt: 6000, archived: true, completedButUnconfirmed: true }),
      makeSession({ id: 's-draft', updatedAt: 6500, isDraft: true }),
    ]

    const indicatorMap = new Map<string, InboxSessionIndicatorStatus>([
      ['s-blocked', 'running'],
      ['s-running', 'running'],
      ['s-archived', 'blocked'],
    ])

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap,
      pendingAskCountBySession: new Map([['s-blocked', 1]]),
    })

    expect(groups.blocked.map((i) => i.sessionId)).toEqual(['s-blocked'])
    expect(groups.running.map((i) => i.sessionId)).toEqual(['s-running'])
    expect(groups.readyForReview.map((i) => i.sessionId)).toEqual(['s-review'])
    expect(groups.automations).toEqual([])
    expect(computeInboxBadgeCount(groups)).toBe(1)
  })

  test('blocked 原因标签精确覆盖 AskUser / ExitPlan / Permission / T3 待答与兜底', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-ask', updatedAt: 5000 }),
      makeSession({ id: 's-plan', updatedAt: 4900 }),
      makeSession({ id: 's-perm', updatedAt: 4800 }),
      makeSession({ id: 's-t3', updatedAt: 4700 }),
      makeSession({ id: 's-multi', updatedAt: 4600 }),
      makeSession({ id: 's-fallback', updatedAt: 4500 }),
    ]

    const indicatorMap = new Map<string, InboxSessionIndicatorStatus>([
      ['s-fallback', 'blocked'],
    ])

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap,
      pendingAskCountBySession: new Map([['s-ask', 1], ['s-multi', 2]]),
      pendingExitPlanCountBySession: new Map([['s-plan', 1]]),
      pendingPermCountBySession: new Map([['s-perm', 1], ['s-multi', 1]]),
      t3Watches: [
        makeWatch({ threadId: 't3-1', parentSessionId: 's-t3', pendingRequestCount: 1 }),
      ],
    })

    const byId = new Map(groups.blocked.map((item) => [item.sessionId, item]))
    expect(byId.get('s-ask')?.reasonLabel).toBe('AskUser 等待回答')
    expect(byId.get('s-plan')?.reasonLabel).toBe('计划待审批')
    expect(byId.get('s-perm')?.reasonLabel).toBe('权限待确认')
    expect(byId.get('s-t3')?.reasonLabel).toBe('T3 等待回答')
    expect(byId.get('s-multi')?.reasonLabel).toBe('AskUser 等待回答 · 权限待确认')
    expect(byId.get('s-fallback')?.reasonLabel).toBe('等待确认')
    expect(computeInboxBadgeCount(groups)).toBe(6)
  })

  test('dismissedReviewKeys：未更新时隐藏，updatedAt 晚于 dismissedAt 时重新出现', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-dismissed-equal', updatedAt: 3000, completedButUnconfirmed: true }),
      makeSession({ id: 's-dismissed-older', updatedAt: 2500, completedButUnconfirmed: true }),
      makeSession({ id: 's-reappeared', updatedAt: 3500, completedButUnconfirmed: true }),
      makeSession({ id: 's-indicator-completed', updatedAt: 3200 }),
    ]

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap: new Map([['s-indicator-completed', 'completed']]),
      dismissedReviewKeys: {
        's-dismissed-equal': 3000,
        's-dismissed-older': 3000,
        's-reappeared': 3000,
      },
    })

    expect(groups.readyForReview.map((i) => i.sessionId)).toEqual([
      's-reappeared',
      's-indicator-completed',
    ])
  })

  test('定时任务默认收纳到 automations，不进 readyForReview；blocked/running 会同步上浮并标明定时任务', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 'auto-idle', sourceAutomationId: 'a1', updatedAt: 1000 }),
      makeSession({ id: 'auto-done', sourceAutomationId: 'a2', updatedAt: 2000, completedButUnconfirmed: true }),
      makeSession({ id: 'auto-run', sourceAutomationId: 'a3', updatedAt: 3000 }),
      makeSession({ id: 'auto-block', sourceAutomationId: 'a4', updatedAt: 4000 }),
      makeSession({ id: 'auto-graduated', sourceAutomationId: 'a5', automationGraduated: true, updatedAt: 2500, completedButUnconfirmed: true }),
      makeSession({ id: 'auto-archived', sourceAutomationId: 'a6', archived: true, updatedAt: 5000 }),
    ]

    const indicatorMap = new Map<string, InboxSessionIndicatorStatus>([
      ['auto-done', 'completed'],
      ['auto-run', 'running'],
      ['auto-block', 'running'],
    ])

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap,
      pendingPermCountBySession: new Map([['auto-block', 1]]),
    })

    // blocked 与 running 上浮且带 isAutomation = true
    expect(groups.blocked.map((i) => i.sessionId)).toEqual(['auto-block'])
    expect(groups.blocked[0]?.isAutomation).toBe(true)

    expect(groups.running.map((i) => i.sessionId)).toEqual(['auto-run'])
    expect(groups.running[0]?.isAutomation).toBe(true)

    // 普通定时任务即使 completed 也不污染 readyForReview；已毕业会话回归普通待看
    expect(groups.readyForReview.map((i) => i.sessionId)).toEqual(['auto-graduated'])

    // automations 包含所有未归档、未毕业的定时任务，并按 blocked > running > completed > idle 排序
    expect(groups.automations.map((i) => i.sessionId)).toEqual([
      'auto-block',
      'auto-run',
      'auto-done',
      'auto-idle',
    ])
    expect(computeInboxBadgeCount(groups)).toBe(1)
  })

  test('running 识别活跃 T3 线程并忽略已终结 T3 线程', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-t3-active', updatedAt: 3000 }),
      makeSession({ id: 's-t3-settled', updatedAt: 2000 }),
    ]

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap: new Map(),
      t3Watches: [
        makeWatch({ threadId: 't-run', parentSessionId: 's-t3-active', status: 'waiting', activeRunId: null }),
        makeWatch({ threadId: 't-done', parentSessionId: 's-t3-settled', status: 'completed', activeRunId: null }),
        // 孤儿 T3 watch 不应引发异常
        makeWatch({ threadId: 't-orphan', parentSessionId: 'missing-session', status: 'running' }),
      ],
    })

    expect(isT3WatchActive({ status: 'waiting', activeRunId: null, pendingRequestCount: 0 })).toBe(true)
    expect(isT3WatchActive({ status: 'completed', activeRunId: null, pendingRequestCount: 0 })).toBe(false)
    expect(groups.running.map((i) => i.sessionId)).toEqual(['s-t3-active'])
    expect(groups.running[0]?.activeT3Count).toBe(1)
  })

  test('子会话计数、跨工作区子会话、阻塞子会话、孤儿子会话与去重均安全处理', () => {
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 'parent', workspaceId: 'ws-a', updatedAt: 5000 }),
      // 跨工作区运行中子会话：应计入 parent.childSessionCount 且不在 running 重复出现
      makeSession({ id: 'child-run', parentSessionId: 'parent', workspaceId: 'ws-b', updatedAt: 4500 }),
      // 跨工作区阻塞子会话：必须上浮到 blocked 供用户审批，同时计入 parent 子会话数
      makeSession({ id: 'child-block', parentSessionId: 'parent', workspaceId: 'ws-b', updatedAt: 4600 }),
      // 孤儿子会话（父会话缺失）：作为独立项安全展示
      makeSession({ id: 'orphan-run', parentSessionId: 'deleted-parent', workspaceId: 'ws-b', updatedAt: 4200 }),
      // 重复 session 条目：只计一次，取最新 updatedAt
      makeSession({ id: 'parent', workspaceId: 'ws-a', updatedAt: 5200 }),
      // 异常自环/互环数据：不死循环且不丢失
      makeSession({ id: 'cyc-a', parentSessionId: 'cyc-b', workspaceId: 'ws-a', updatedAt: 3100 }),
      makeSession({ id: 'cyc-b', parentSessionId: 'cyc-a', workspaceId: 'ws-a', updatedAt: 3000 }),
    ]

    const indicatorMap = new Map<string, InboxSessionIndicatorStatus>([
      ['child-run', 'running'],
      ['orphan-run', 'running'],
      ['cyc-a', 'running'],
    ])

    const groups = buildPersonalInboxGroups({
      sessions,
      workspaces: WORKSPACES,
      indicatorMap,
      pendingAskCountBySession: new Map([['child-block', 1]]),
    })

    // child-block 上浮到 blocked，且保留自己的跨工作区名 Proma
    expect(groups.blocked.map((i) => i.sessionId)).toEqual(['child-block'])
    expect(groups.blocked[0]?.workspaceName).toBe('Proma')

    // parent 因有活跃子会话自动进入 running（且只出现一次，updatedAt 取最新 5200）
    const parentItem = groups.running.find((i) => i.sessionId === 'parent')
    expect(parentItem).toBeDefined()
    expect(parentItem?.updatedAt).toBe(5200)
    expect(parentItem?.childSessionCount).toBe(2)
    expect(parentItem?.activeChildCount).toBe(2)

    // child-run 不在 running 中重复出现
    expect(groups.running.some((i) => i.sessionId === 'child-run')).toBe(false)

    // 孤儿子会话与互环会话安全出现
    const orphanItem = groups.running.find((i) => i.sessionId === 'orphan-run')
    expect(orphanItem?.isOrphanChild).toBe(true)
    expect(groups.running.some((i) => i.sessionId === 'cyc-a')).toBe(true)
    expect(computeInboxBadgeCount(groups)).toBe(1)
  })

  test('countPendingRequestsBySession 与 buildPinnedInboxItems 辅助函数行为正确', () => {
    const counts = countPendingRequestsBySession(new Map([
      ['s1', [{ id: 'r1' }, { id: 'r2' }]],
      ['s2', []],
    ]))
    expect(counts.get('s1')).toBe(2)
    expect(counts.has('s2')).toBe(false)

    const sessions = [
      makeSession({ id: 's1', workspaceId: 'ws-a', updatedAt: 1000 }),
      makeSession({ id: 's2', workspaceId: 'ws-b', updatedAt: 2000 }),
      makeSession({ id: 's3', archived: true, updatedAt: 3000 }),
    ]
    const indicatorMap = new Map<string, InboxSessionIndicatorStatus>([
      ['s1', 'running'],
    ])
    const groups = buildPersonalInboxGroups({ sessions, workspaces: WORKSPACES, indicatorMap })
    const pinned = buildPinnedInboxItems({
      pinnedSessionIds: ['s2', 's1', 's2', 's3', 'missing'],
      sessions,
      workspaces: WORKSPACES,
      groups,
      indicatorMap,
      maxItems: 6,
    })

    expect(pinned.map((p) => p.sessionId)).toEqual(['s2', 's1'])
    expect(pinned[0]?.workspaceName).toBe('Proma')
    expect(pinned[1]?.status).toBe('running')
  })
})
