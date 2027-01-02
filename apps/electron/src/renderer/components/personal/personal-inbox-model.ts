/**
 * Proma 个人版 · 控制面收件箱纯函数模型
 *
 * 无 React / Electron / DOM 依赖，便于桌面端与 Web Remote 复用及单测。
 */

import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import type { PersonalT3WatchItem } from '../../../types/personal-control-plane'

export type InboxSessionIndicatorStatus = 'idle' | 'running' | 'blocked' | 'completed'

export type SessionLookup<T> = ReadonlyMap<string, T> | Readonly<Record<string, T>>

export interface PersonalInboxModelInput {
  sessions: readonly AgentSessionMeta[]
  workspaces: readonly AgentWorkspace[]
  indicatorMap: SessionLookup<InboxSessionIndicatorStatus>
  pendingAskCountBySession?: SessionLookup<number>
  pendingExitPlanCountBySession?: SessionLookup<number>
  pendingPermCountBySession?: SessionLookup<number>
  t3Watches?: readonly PersonalT3WatchItem[]
  dismissedReviewKeys?: Readonly<Record<string, number>>
}

export type PersonalInboxGroupKey = 'blocked' | 'running' | 'readyForReview' | 'automations'

export type PersonalInboxStatus = 'blocked' | 'running' | 'completed' | 'idle'

export interface PersonalInboxItem {
  sessionId: string
  title: string
  workspaceId?: string
  workspaceName: string
  status: PersonalInboxStatus
  reasonLabel: string
  updatedAt: number
  isAutomation: boolean
  sourceAutomationId?: string
  completedButUnconfirmed: boolean
  parentSessionId?: string
  isOrphanChild: boolean
  childSessionCount: number
  activeChildCount: number
  t3Watches: PersonalT3WatchItem[]
  activeT3Count: number
  pendingT3RequestCount: number
  pendingAskCount: number
  pendingExitPlanCount: number
  pendingPermCount: number
}

export interface PersonalInboxGroups {
  blocked: PersonalInboxItem[]
  running: PersonalInboxItem[]
  readyForReview: PersonalInboxItem[]
  automations: PersonalInboxItem[]
}

export interface PersonalPinnedSessionItem {
  sessionId: string
  title: string
  workspaceId?: string
  workspaceName: string
  status: PersonalInboxStatus
  isAutomation: boolean
  updatedAt: number
}

const T3_SETTLED_STATUSES = new Set([
  'idle',
  'completed',
  'interrupted',
  'failed',
  'cancelled',
  'rolled_back',
])

export function isT3WatchActive(
  watch: Pick<PersonalT3WatchItem, 'status' | 'activeRunId' | 'pendingRequestCount'>,
): boolean {
  if ((watch.pendingRequestCount ?? 0) > 0) return true
  if (watch.activeRunId) return true
  if (!watch.status) return true
  return !T3_SETTLED_STATUSES.has(watch.status)
}

export function countPendingRequestsBySession(
  map: ReadonlyMap<string, readonly unknown[]>,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const [sessionId, items] of map) {
    if (items.length > 0) {
      counts.set(sessionId, items.length)
    }
  }
  return counts
}

function getLookupValue<T>(lookup: SessionLookup<T> | undefined, key: string): T | undefined {
  if (!lookup) return undefined
  if (lookup instanceof Map) {
    return lookup.get(key)
  }
  return (lookup as Readonly<Record<string, T>>)[key]
}

function getPositiveCount(lookup: SessionLookup<number> | undefined, key: string): number {
  const value = getLookupValue(lookup, key)
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function isInParentCycle(
  startId: string,
  sessionMap: ReadonlyMap<string, AgentSessionMeta>,
): boolean {
  const visited = new Set<string>([startId])
  let cursor = sessionMap.get(startId)?.parentSessionId
  while (cursor) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = sessionMap.get(cursor)?.parentSessionId
  }
  return false
}

function buildBlockedReasonLabel(params: {
  pendingAskCount: number
  pendingExitPlanCount: number
  pendingPermCount: number
  pendingT3RequestCount: number
}): string {
  const reasons: string[] = []
  if (params.pendingAskCount > 0) reasons.push('AskUser 等待回答')
  if (params.pendingExitPlanCount > 0) reasons.push('计划待审批')
  if (params.pendingPermCount > 0) reasons.push('权限待确认')
  if (params.pendingT3RequestCount > 0) reasons.push('T3 等待回答')
  return reasons.length > 0 ? reasons.join(' · ') : '等待确认'
}

function buildRunningReasonLabel(params: {
  indicator: InboxSessionIndicatorStatus
  activeT3Count: number
  activeChildCount: number
}): string {
  if (params.indicator === 'running' && params.activeT3Count > 0) {
    return `运行中 · ${params.activeT3Count} 个 T3 线程`
  }
  if (params.activeT3Count > 0) {
    return `${params.activeT3Count} 个 T3 线程运行中`
  }
  if (params.indicator !== 'running' && params.activeChildCount > 0) {
    return `${params.activeChildCount} 个子会话运行中`
  }
  return '运行中'
}

interface SessionSignals {
  session: AgentSessionMeta
  indicator: InboxSessionIndicatorStatus
  pendingAskCount: number
  pendingExitPlanCount: number
  pendingPermCount: number
  t3Watches: PersonalT3WatchItem[]
  activeT3Count: number
  pendingT3RequestCount: number
  isAutomation: boolean
  isSelfBlocked: boolean
  isSelfRunning: boolean
  isSelfCompleted: boolean
  hasLiveParent: boolean
  isOrphanChild: boolean
}

function resolveWorkspaceName(
  workspaceId: string | undefined,
  workspaceNameById: ReadonlyMap<string, string>,
): string {
  if (!workspaceId) return '默认工作区'
  return workspaceNameById.get(workspaceId) ?? '未知工作区'
}

function sortByUpdatedDesc(a: PersonalInboxItem, b: PersonalInboxItem): number {
  return b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId)
}

const AUTOMATION_STATUS_ORDER: Record<PersonalInboxStatus, number> = {
  blocked: 0,
  running: 1,
  completed: 2,
  idle: 3,
}

function sortAutomations(a: PersonalInboxItem, b: PersonalInboxItem): number {
  const rankDiff = AUTOMATION_STATUS_ORDER[a.status] - AUTOMATION_STATUS_ORDER[b.status]
  if (rankDiff !== 0) return rankDiff
  return sortByUpdatedDesc(a, b)
}

export function buildPersonalInboxGroups(input: PersonalInboxModelInput): PersonalInboxGroups {
  const {
    sessions,
    workspaces,
    indicatorMap,
    pendingAskCountBySession,
    pendingExitPlanCountBySession,
    pendingPermCountBySession,
    t3Watches = [],
    dismissedReviewKeys = {},
  } = input

  const workspaceNameById = new Map<string, string>()
  for (const ws of workspaces) {
    workspaceNameById.set(ws.id, ws.name)
  }

  // 去重并过滤归档/草稿会话，防止同一会话被重复计算
  const activeSessionMap = new Map<string, AgentSessionMeta>()
  for (const session of sessions) {
    if (!session?.id || session.archived || session.isDraft) continue
    const existing = activeSessionMap.get(session.id)
    if (!existing || session.updatedAt >= existing.updatedAt) {
      activeSessionMap.set(session.id, session)
    }
  }

  // 按 parentSessionId 聚合 T3 监视线程，同一会话内按 threadId 去重
  const watchesBySession = new Map<string, PersonalT3WatchItem[]>()
  const seenWatchKeys = new Set<string>()
  for (const watch of t3Watches) {
    if (!watch?.parentSessionId || !watch.threadId) continue
    const dedupKey = `${watch.parentSessionId}\u0000${watch.threadId}`
    if (seenWatchKeys.has(dedupKey)) continue
    seenWatchKeys.add(dedupKey)
    const list = watchesBySession.get(watch.parentSessionId) ?? []
    list.push(watch)
    watchesBySession.set(watch.parentSessionId, list)
  }

  // 计算每个会话的独立信号与父子归属
  const signalMap = new Map<string, SessionSignals>()
  const childrenByParentId = new Map<string, SessionSignals[]>()

  for (const session of activeSessionMap.values()) {
    const indicator = getLookupValue(indicatorMap, session.id) ?? 'idle'
    const pendingAskCount = getPositiveCount(pendingAskCountBySession, session.id)
    const pendingExitPlanCount = getPositiveCount(pendingExitPlanCountBySession, session.id)
    const pendingPermCount = getPositiveCount(pendingPermCountBySession, session.id)
    const sessionWatches = watchesBySession.get(session.id) ?? []
    const pendingT3RequestCount = sessionWatches.reduce(
      (sum, watch) => sum + (watch.pendingRequestCount && watch.pendingRequestCount > 0 ? watch.pendingRequestCount : 0),
      0,
    )
    const activeT3Count = sessionWatches.filter(isT3WatchActive).length
    const isAutomation = Boolean(session.sourceAutomationId && !session.automationGraduated)

    const isSelfBlocked =
      indicator === 'blocked'
      || pendingAskCount > 0
      || pendingExitPlanCount > 0
      || pendingPermCount > 0
      || pendingT3RequestCount > 0

    const isSelfRunning = !isSelfBlocked && (indicator === 'running' || activeT3Count > 0)
    const isSelfCompleted =
      !isSelfBlocked
      && !isSelfRunning
      && (session.completedButUnconfirmed === true || indicator === 'completed')

    const parentId = session.parentSessionId
    const hasLiveParent = Boolean(
      parentId
      && parentId !== session.id
      && activeSessionMap.has(parentId)
      && !isInParentCycle(session.id, activeSessionMap),
    )
    const isOrphanChild = Boolean(parentId && !hasLiveParent)

    const signal: SessionSignals = {
      session,
      indicator,
      pendingAskCount,
      pendingExitPlanCount,
      pendingPermCount,
      t3Watches: sessionWatches,
      activeT3Count,
      pendingT3RequestCount,
      isAutomation,
      isSelfBlocked,
      isSelfRunning,
      isSelfCompleted,
      hasLiveParent,
      isOrphanChild,
    }

    signalMap.set(session.id, signal)

    if (hasLiveParent && parentId) {
      const list = childrenByParentId.get(parentId) ?? []
      list.push(signal)
      childrenByParentId.set(parentId, list)
    }
  }

  const blocked: PersonalInboxItem[] = []
  const running: PersonalInboxItem[] = []
  const readyForReview: PersonalInboxItem[] = []
  const automations: PersonalInboxItem[] = []

  const makeItem = (
    sig: SessionSignals,
    status: PersonalInboxStatus,
    reasonLabel: string,
    childSessionCount: number,
    activeChildCount: number,
  ): PersonalInboxItem => ({
    sessionId: sig.session.id,
    title: sig.session.title || '未命名会话',
    workspaceId: sig.session.workspaceId,
    workspaceName: resolveWorkspaceName(sig.session.workspaceId, workspaceNameById),
    status,
    reasonLabel,
    updatedAt: sig.session.updatedAt,
    isAutomation: sig.isAutomation,
    sourceAutomationId: sig.session.sourceAutomationId,
    completedButUnconfirmed: sig.session.completedButUnconfirmed === true,
    parentSessionId: sig.session.parentSessionId,
    isOrphanChild: sig.isOrphanChild,
    childSessionCount,
    activeChildCount,
    t3Watches: sig.t3Watches,
    activeT3Count: sig.activeT3Count,
    pendingT3RequestCount: sig.pendingT3RequestCount,
    pendingAskCount: sig.pendingAskCount,
    pendingExitPlanCount: sig.pendingExitPlanCount,
    pendingPermCount: sig.pendingPermCount,
  })

  for (const sig of signalMap.values()) {
    const children = childrenByParentId.get(sig.session.id) ?? []
    const childSessionCount = children.length
    const activeChildCount = children.filter((child) => child.isSelfRunning || child.isSelfBlocked).length

    // 属于活跃父会话的子会话：若自身阻塞则直接浮到 blocked 供用户审批；否则归并入父会话的子会话计数避免重复
    if (sig.hasLiveParent) {
      if (sig.isSelfBlocked) {
        const item = makeItem(
          sig,
          'blocked',
          buildBlockedReasonLabel(sig),
          childSessionCount,
          activeChildCount,
        )
        blocked.push(item)
        if (sig.isAutomation) {
          automations.push(item)
        }
      } else if (sig.isAutomation) {
        const status: PersonalInboxStatus = sig.isSelfRunning
          ? 'running'
          : sig.isSelfCompleted
            ? 'completed'
            : 'idle'
        const reason = status === 'running'
          ? buildRunningReasonLabel({
              indicator: sig.indicator,
              activeT3Count: sig.activeT3Count,
              activeChildCount,
            })
          : status === 'completed'
            ? '最近巡检已完成'
            : '静默巡检'
        automations.push(makeItem(sig, status, reason, childSessionCount, activeChildCount))
      }
      continue
    }

    if (sig.isSelfBlocked) {
      const item = makeItem(
        sig,
        'blocked',
        buildBlockedReasonLabel(sig),
        childSessionCount,
        activeChildCount,
      )
      blocked.push(item)
      if (sig.isAutomation) {
        automations.push(item)
      }
      continue
    }

    const isEffectiveRunning = sig.isSelfRunning || activeChildCount > 0
    if (isEffectiveRunning) {
      const item = makeItem(
        sig,
        'running',
        buildRunningReasonLabel({
          indicator: sig.indicator,
          activeT3Count: sig.activeT3Count,
          activeChildCount,
        }),
        childSessionCount,
        activeChildCount,
      )
      running.push(item)
      if (sig.isAutomation) {
        automations.push(item)
      }
      continue
    }

    if (sig.isAutomation) {
      const status: PersonalInboxStatus = sig.isSelfCompleted ? 'completed' : 'idle'
      const reason = sig.isSelfCompleted ? '最近巡检已完成' : '静默巡检'
      automations.push(makeItem(sig, status, reason, childSessionCount, activeChildCount))
      continue
    }

    if (sig.isSelfCompleted) {
      const dismissedAt = dismissedReviewKeys[sig.session.id]
      if (typeof dismissedAt === 'number' && sig.session.updatedAt <= dismissedAt) {
        continue
      }
      readyForReview.push(
        makeItem(sig, 'completed', '已完成待查看', childSessionCount, activeChildCount),
      )
    }
  }

  blocked.sort(sortByUpdatedDesc)
  running.sort(sortByUpdatedDesc)
  readyForReview.sort(sortByUpdatedDesc)
  automations.sort(sortAutomations)

  return {
    blocked,
    running,
    readyForReview,
    automations,
  }
}

export function computeInboxBadgeCount(groups: Pick<PersonalInboxGroups, 'blocked'>): number {
  return groups.blocked.length
}

export function buildPinnedInboxItems(params: {
  pinnedSessionIds: readonly string[]
  sessions: readonly AgentSessionMeta[]
  workspaces: readonly AgentWorkspace[]
  groups: PersonalInboxGroups
  indicatorMap: SessionLookup<InboxSessionIndicatorStatus>
  maxItems?: number
}): PersonalPinnedSessionItem[] {
  const { pinnedSessionIds, sessions, workspaces, groups, indicatorMap, maxItems = 8 } = params
  if (pinnedSessionIds.length === 0) return []

  const workspaceNameById = new Map<string, string>()
  for (const ws of workspaces) {
    workspaceNameById.set(ws.id, ws.name)
  }

  const sessionById = new Map<string, AgentSessionMeta>()
  for (const session of sessions) {
    if (!session.archived && !session.isDraft) {
      sessionById.set(session.id, session)
    }
  }

  const statusById = new Map<string, PersonalInboxStatus>()
  for (const item of groups.automations) statusById.set(item.sessionId, item.status)
  for (const item of groups.readyForReview) statusById.set(item.sessionId, 'completed')
  for (const item of groups.running) statusById.set(item.sessionId, 'running')
  for (const item of groups.blocked) statusById.set(item.sessionId, 'blocked')

  const result: PersonalPinnedSessionItem[] = []
  const seen = new Set<string>()
  for (const sessionId of pinnedSessionIds) {
    if (seen.has(sessionId)) continue
    seen.add(sessionId)
    const session = sessionById.get(sessionId)
    if (!session) continue
    const indicator = getLookupValue(indicatorMap, sessionId)
    const status: PersonalInboxStatus = statusById.get(sessionId)
      ?? (indicator ?? (session.completedButUnconfirmed ? 'completed' : 'idle'))
    result.push({
      sessionId: session.id,
      title: session.title || '未命名会话',
      workspaceId: session.workspaceId,
      workspaceName: resolveWorkspaceName(session.workspaceId, workspaceNameById),
      status,
      isAutomation: Boolean(session.sourceAutomationId && !session.automationGraduated),
      updatedAt: session.updatedAt,
    })
    if (result.length >= maxItems) break
  }

  return result
}
