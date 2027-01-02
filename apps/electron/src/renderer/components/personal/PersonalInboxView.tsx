/**
 * PersonalInboxView - Proma 个人版控制面收件箱视图
 *
 * 聚合跨工作区的会话实时状态：
 * - 顶部固定条（Pin Bar）：跨项目常驻会话快速跳转
 * - 等我决定（blocked）：AskUser / ExitPlan / Permission / T3 待答
 * - 运行中（running）：活跃会话、子会话与活跃 T3 线程
 * - 刚完成待看（readyForReview）：已完成待确认会话，支持一键已阅
 * - 静默巡检收纳区（automations）：默认折叠，避免定时巡检噪音
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitBranch,
  Inbox,
  Loader2,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  agentSessionIndicatorMapAtom,
  allPendingAskUserRequestsAtom,
  allPendingExitPlanRequestsAtom,
  allPendingPermissionRequestsAtom,
  unviewedCompletedSessionIdsAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import type {
  PersonalControlPlaneState,
  PersonalT3WatchItem,
} from '../../../types/personal-control-plane'
import {
  buildPersonalInboxGroups,
  buildPinnedInboxItems,
  countPendingRequestsBySession,
  type PersonalInboxItem,
  type PersonalInboxStatus,
  type PersonalPinnedSessionItem,
} from './personal-inbox-model'

const DEFAULT_CONTROL_PLANE_STATE: PersonalControlPlaneState = {
  version: 1,
  dismissedReviewKeys: {},
  pinnedSessionIds: [],
}

const T3_POLL_INTERVAL_MS = 15_000

function formatShortTime(timestamp: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  const now = Date.now()
  const diffMs = now - timestamp
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`

  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function getStatusDotClass(status: PersonalInboxStatus): string {
  switch (status) {
    case 'blocked':
      return 'bg-amber-500'
    case 'running':
      return 'bg-blue-500 animate-pulse'
    case 'completed':
      return 'bg-emerald-500'
    default:
      return 'bg-muted-foreground/40'
  }
}

function getReasonPillClass(status: PersonalInboxStatus): string {
  switch (status) {
    case 'blocked':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/25'
    case 'running':
      return 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20'
    case 'completed':
      return 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20'
    default:
      return 'bg-muted text-muted-foreground border-border'
  }
}

interface InboxRowProps {
  item: PersonalInboxItem
  isPinned: boolean
  showDismissAction?: boolean
  pendingActionKey: string | null
  onOpen: (item: PersonalInboxItem) => void
  onDismiss?: (item: PersonalInboxItem) => void
  onTogglePin: (sessionId: string) => void
}

function InboxRow({
  item,
  isPinned,
  showDismissAction,
  pendingActionKey,
  onOpen,
  onDismiss,
  onTogglePin,
}: InboxRowProps): React.ReactElement {
  const isDismissing = pendingActionKey === `dismiss:${item.sessionId}`
  const isPinning = pendingActionKey === `pin:${item.sessionId}`

  return (
    <div
      className={cn(
        'group flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 px-3 py-2.5 sm:px-3.5 rounded-lg border border-border bg-card min-w-0',
        'hover:border-foreground/20 hover:bg-accent/30 transition-colors',
      )}
    >
      <div className="flex items-start sm:items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
        <span
          className={cn('h-2 w-2 mt-1.5 sm:mt-0 rounded-full flex-shrink-0', getStatusDotClass(item.status))}
          aria-hidden="true"
        />

        <button
          type="button"
          onClick={() => onOpen(item)}
          className="flex-1 min-w-0 text-left focus:outline-none"
        >
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 min-w-0">
            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium bg-muted text-muted-foreground flex-shrink-0 max-w-[120px] truncate">
              {item.workspaceName}
            </span>
            {item.isAutomation && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] bg-muted/80 text-muted-foreground border border-border flex-shrink-0">
                <Clock size={10} />
                <span>定时任务</span>
              </span>
            )}
            <span className="text-[13px] font-medium text-foreground line-clamp-2 sm:line-clamp-none sm:truncate break-words min-w-0 flex-1 basis-full sm:basis-auto">
              {item.title}
            </span>
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground min-w-0">
            <span
              className={cn(
                'inline-flex items-center px-1.5 py-0 rounded border text-[11px] leading-4',
                getReasonPillClass(item.status),
              )}
            >
              {item.reasonLabel}
            </span>

            {item.childSessionCount > 0 && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0 rounded bg-muted/70 text-muted-foreground leading-4">
                <GitBranch size={10} />
                <span>
                  {item.activeChildCount > 0
                    ? `${item.activeChildCount}/${item.childSessionCount} 子会话`
                    : `${item.childSessionCount} 子会话`}
                </span>
              </span>
            )}

            {item.t3Watches.length > 0 && (
              <span
                className={cn(
                  'inline-flex items-center gap-1 px-1.5 py-0 rounded leading-4',
                  item.pendingT3RequestCount > 0
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'bg-muted/70 text-muted-foreground',
                )}
                title={item.t3Watches.map((w) => `${w.title} (${w.status ?? 'watching'})`).join('\n')}
              >
                <Terminal size={10} />
                <span>
                  T3 {item.t3Watches.length}
                  {item.pendingT3RequestCount > 0 ? ` · 待答 ${item.pendingT3RequestCount}` : ''}
                </span>
              </span>
            )}

            <span className="ml-auto flex-shrink-0 tabular-nums">
              {formatShortTime(item.updatedAt)}
            </span>
          </div>
        </button>
      </div>

      <div className="flex items-center justify-end gap-1.5 sm:gap-1 flex-shrink-0 flex-wrap pt-1.5 sm:pt-0 border-t border-border/50 sm:border-t-0">
        {showDismissAction && onDismiss && (
          <button
            type="button"
            disabled={isDismissing}
            onClick={() => onDismiss(item)}
            title="标记为已阅"
            className={cn(
              'inline-flex items-center gap-1 px-2.5 sm:px-2 py-1 min-h-[32px] sm:min-h-0 rounded-md text-[12px] border border-border',
              'bg-background text-muted-foreground hover:text-foreground hover:bg-accent transition-colors',
              'disabled:opacity-50',
            )}
          >
            {isDismissing ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
            <span>已阅</span>
          </button>
        )}

        <button
          type="button"
          disabled={isPinning}
          onClick={() => onTogglePin(item.sessionId)}
          title={isPinned ? '取消固定' : '固定到顶部'}
          className={cn(
            'inline-flex items-center justify-center p-1.5 min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 rounded-md border transition-colors disabled:opacity-50',
            isPinned
              ? 'border-primary/30 bg-primary/10 text-primary hover:bg-primary/15'
              : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-accent',
          )}
        >
          {isPinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>

        <button
          type="button"
          onClick={() => onOpen(item)}
          className={cn(
            'inline-flex items-center gap-1 px-2.5 py-1 min-h-[32px] sm:min-h-0 rounded-md text-[12px] font-medium',
            'bg-primary/10 text-primary hover:bg-primary/20 transition-colors',
          )}
        >
          <span>打开</span>
          <ExternalLink size={11} />
        </button>
      </div>
    </div>
  )
}

interface InboxSectionProps {
  title: string
  count: number
  icon: React.ReactNode
  accentClass?: string
  children: React.ReactNode
}

function InboxSection({
  title,
  count,
  icon,
  accentClass,
  children,
}: InboxSectionProps): React.ReactElement {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2 px-0.5">
        <span className={cn('flex items-center gap-1.5 text-[12px] font-semibold tracking-wide', accentClass ?? 'text-foreground')}>
          {icon}
          <span>{title}</span>
        </span>
        <span className="px-1.5 py-0 rounded-full text-[11px] font-medium bg-muted text-muted-foreground tabular-nums">
          {count}
        </span>
      </div>
      <div className="space-y-1.5">{children}</div>
    </section>
  )
}

function PinnedSessionBar({
  items,
  onOpen,
  onUnpin,
}: {
  items: readonly PersonalPinnedSessionItem[]
  onOpen: (item: PersonalPinnedSessionItem) => void
  onUnpin: (sessionId: string) => void
}): React.ReactElement | null {
  if (items.length === 0) return null

  return (
    <div
      className="flex items-center gap-2 px-3 sm:px-5 py-2 border-b border-border bg-muted/25 overflow-x-auto touch-pan-x scrollbar-thin max-w-full"
      style={{ WebkitOverflowScrolling: 'touch' }}
    >
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground flex-shrink-0">
        <Pin size={11} />
        <span>固定</span>
      </span>
      <div className="flex items-center gap-1.5 flex-nowrap">
        {items.map((item) => (
          <div
            key={item.sessionId}
            className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-md border border-border bg-card text-[12px] max-w-[180px] sm:max-w-[220px] flex-shrink-0 hover:border-foreground/20 transition-colors"
          >
            <span
              className={cn('h-1.5 w-1.5 rounded-full flex-shrink-0', getStatusDotClass(item.status))}
              aria-hidden="true"
            />
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="flex items-center gap-1.5 min-w-0 text-left hover:text-foreground transition-colors"
              title={`${item.workspaceName} · ${item.title}`}
            >
              <span className="text-[10px] text-muted-foreground flex-shrink-0 max-w-[64px] truncate">
                {item.workspaceName}
              </span>
              <span className="text-foreground truncate">{item.title}</span>
            </button>
            <button
              type="button"
              onClick={() => onUnpin(item.sessionId)}
              title="取消固定"
              className="p-0.5 rounded text-muted-foreground/70 hover:text-foreground hover:bg-muted transition-colors flex-shrink-0"
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export function PersonalInboxView(): React.ReactElement {
  const sessions = useAtomValue(agentSessionsAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const indicatorMap = useAtomValue(agentSessionIndicatorMapAtom)
  const pendingAskMap = useAtomValue(allPendingAskUserRequestsAtom)
  const pendingExitPlanMap = useAtomValue(allPendingExitPlanRequestsAtom)
  const pendingPermMap = useAtomValue(allPendingPermissionRequestsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setSearchDialogOpen = useSetAtom(searchDialogOpenAtom)
  const openSession = useOpenSession()

  const [t3Watches, setT3Watches] = React.useState<PersonalT3WatchItem[]>([])
  const [t3Refreshing, setT3Refreshing] = React.useState(false)
  const [t3Hint, setT3Hint] = React.useState<string | null>(null)
  const [controlPlaneState, setControlPlaneState] = React.useState<PersonalControlPlaneState>(
    DEFAULT_CONTROL_PLANE_STATE,
  )
  const [automationsExpanded, setAutomationsExpanded] = React.useState(false)
  const [pendingActionKey, setPendingActionKey] = React.useState<string | null>(null)

  const refreshT3Snapshot = React.useCallback(async (manual = false) => {
    const fetcher = window.electronAPI?.getPersonalT3WatchSnapshot
    if (typeof fetcher !== 'function') {
      if (manual) setT3Hint('当前环境不支持 T3 快照')
      return
    }
    setT3Refreshing(true)
    if (manual) setT3Hint(null)
    try {
      const snapshot = await fetcher()
      if (snapshot && Array.isArray(snapshot.watches)) {
        setT3Watches(snapshot.watches)
      }
      if (manual) {
        const count = snapshot?.watches?.length ?? 0
        setT3Hint(count > 0 ? `T3 已刷新 (${count})` : 'T3 已刷新')
      }
    } catch {
      if (manual) setT3Hint('T3 快照不可用')
    } finally {
      setT3Refreshing(false)
    }
  }, [])

  const loadControlPlaneState = React.useCallback(async () => {
    const getter = window.electronAPI?.getPersonalControlPlaneState
    if (typeof getter !== 'function') return
    try {
      const state = await getter()
      if (state && typeof state === 'object') {
        setControlPlaneState({
          version: 1,
          dismissedReviewKeys: state.dismissedReviewKeys ?? {},
          pinnedSessionIds: Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : [],
        })
      }
    } catch {
      // Web Remote 或未就绪环境静默降级为本地内存状态
    }
  }, [])

  React.useEffect(() => {
    void loadControlPlaneState()
    void refreshT3Snapshot(false)
    const timer = window.setInterval(() => {
      void refreshT3Snapshot(false)
    }, T3_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [loadControlPlaneState, refreshT3Snapshot])

  const pendingAskCountBySession = React.useMemo(
    () => countPendingRequestsBySession(pendingAskMap),
    [pendingAskMap],
  )
  const pendingExitPlanCountBySession = React.useMemo(
    () => countPendingRequestsBySession(pendingExitPlanMap),
    [pendingExitPlanMap],
  )
  const pendingPermCountBySession = React.useMemo(
    () => countPendingRequestsBySession(pendingPermMap),
    [pendingPermMap],
  )

  const groups = React.useMemo(
    () =>
      buildPersonalInboxGroups({
        sessions,
        workspaces,
        indicatorMap,
        pendingAskCountBySession,
        pendingExitPlanCountBySession,
        pendingPermCountBySession,
        t3Watches,
        dismissedReviewKeys: controlPlaneState.dismissedReviewKeys,
      }),
    [
      sessions,
      workspaces,
      indicatorMap,
      pendingAskCountBySession,
      pendingExitPlanCountBySession,
      pendingPermCountBySession,
      t3Watches,
      controlPlaneState.dismissedReviewKeys,
    ],
  )

  const pinnedSet = React.useMemo(
    () => new Set(controlPlaneState.pinnedSessionIds),
    [controlPlaneState.pinnedSessionIds],
  )

  const pinnedItems = React.useMemo(
    () =>
      buildPinnedInboxItems({
        pinnedSessionIds: controlPlaneState.pinnedSessionIds,
        sessions,
        workspaces,
        groups,
        indicatorMap,
        maxItems: 8,
      }),
    [controlPlaneState.pinnedSessionIds, sessions, workspaces, groups, indicatorMap],
  )

  const handleOpenItem = React.useCallback(
    (item: Pick<PersonalInboxItem, 'sessionId' | 'title'>) => {
      openSession('agent', item.sessionId, item.title)
      setActiveView('conversations')
    },
    [openSession, setActiveView],
  )

  const handleDismissReview = React.useCallback(
    async (item: PersonalInboxItem) => {
      const actionKey = `dismiss:${item.sessionId}`
      setPendingActionKey(actionKey)
      const now = Date.now()
      // 乐观更新本地已阅状态
      setControlPlaneState((prev) => ({
        ...prev,
        dismissedReviewKeys: {
          ...prev.dismissedReviewKeys,
          [item.sessionId]: Math.max(now, item.updatedAt),
        },
      }))
      setUnviewedCompleted((prev) => {
        if (!prev.has(item.sessionId)) return prev
        const next = new Set(prev)
        next.delete(item.sessionId)
        return next
      })

      try {
        const updater = window.electronAPI?.updatePersonalControlPlaneState
        if (typeof updater === 'function') {
          const nextState = await updater({ action: 'dismiss-review', key: item.sessionId })
          if (nextState && typeof nextState === 'object') {
            setControlPlaneState(nextState)
          }
        }
      } catch {
        // 容错：保留本地已阅态，不中断交互
      }

      if (item.completedButUnconfirmed) {
        try {
          const clearer = window.electronAPI?.clearAgentCompletionState
          if (typeof clearer === 'function') {
            const updated = await clearer(item.sessionId)
            if (updated?.id) {
              setAgentSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
            }
          }
        } catch {
          // 忽略非关键清理错误
        }
      }

      setPendingActionKey((prev) => (prev === actionKey ? null : prev))
    },
    [setAgentSessions, setUnviewedCompleted],
  )

  const handleTogglePin = React.useCallback(async (sessionId: string) => {
    const actionKey = `pin:${sessionId}`
    setPendingActionKey(actionKey)

    // 乐观更新
    setControlPlaneState((prev) => {
      const exists = prev.pinnedSessionIds.includes(sessionId)
      return {
        ...prev,
        pinnedSessionIds: exists
          ? prev.pinnedSessionIds.filter((id) => id !== sessionId)
          : [sessionId, ...prev.pinnedSessionIds],
      }
    })

    try {
      const updater = window.electronAPI?.updatePersonalControlPlaneState
      if (typeof updater === 'function') {
        const nextState = await updater({ action: 'toggle-pin-session', key: sessionId })
        if (nextState && typeof nextState === 'object') {
          setControlPlaneState(nextState)
        }
      }
    } catch {
      // Web Remote 拒绝或未就绪时保留本地态，不崩溃
    } finally {
      setPendingActionKey((prev) => (prev === actionKey ? null : prev))
    }
  }, [])

  const hasPrimaryItems =
    groups.blocked.length > 0 || groups.running.length > 0 || groups.readyForReview.length > 0

  return (
    <div
      data-personal-inbox-view="true"
      className="flex flex-col h-full w-full max-w-full bg-background text-foreground overflow-hidden overflow-x-hidden"
    >
      {/* 顶栏 */}
      <header className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 px-3 py-3 sm:px-5 sm:py-3.5 border-b border-border bg-background flex-shrink-0">
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 min-w-0 w-full sm:w-auto sm:flex-1">
          <div className="flex items-center gap-2 flex-shrink-0">
            <Inbox size={18} className="text-foreground/80 flex-shrink-0" />
            <h1 className="text-[15px] font-semibold tracking-tight text-foreground">收件箱</h1>
          </div>

          <div
            className="flex items-center gap-1.5 text-[11px] w-full sm:w-auto overflow-x-auto flex-nowrap sm:flex-wrap touch-pan-x scrollbar-thin pb-0.5 sm:pb-0"
            style={{ WebkitOverflowScrolling: 'touch' }}
          >
            <span
              className={cn(
                'inline-flex items-center gap-1 px-2 py-0.5 rounded-full border tabular-nums flex-shrink-0 whitespace-nowrap',
                groups.blocked.length > 0
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30 font-medium'
                  : 'bg-muted/60 text-muted-foreground border-border',
              )}
            >
              <span>等我决定</span>
              <span>{groups.blocked.length}</span>
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1 px-2 py-0.5 rounded-full border tabular-nums flex-shrink-0 whitespace-nowrap',
                groups.running.length > 0
                  ? 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/25 font-medium'
                  : 'bg-muted/60 text-muted-foreground border-border',
              )}
            >
              <span>运行中</span>
              <span>{groups.running.length}</span>
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1 px-2 py-0.5 rounded-full border tabular-nums flex-shrink-0 whitespace-nowrap',
                groups.readyForReview.length > 0
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25 font-medium'
                  : 'bg-muted/60 text-muted-foreground border-border',
              )}
            >
              <span>待看</span>
              <span>{groups.readyForReview.length}</span>
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border bg-muted/60 text-muted-foreground tabular-nums flex-shrink-0 whitespace-nowrap">
              <span>已折叠巡检</span>
              <span>{groups.automations.length}</span>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:flex-shrink-0">
          {t3Hint && (
            <span className="text-[11px] text-muted-foreground hidden sm:inline">{t3Hint}</span>
          )}
          <button
            type="button"
            disabled={t3Refreshing}
            onClick={() => void refreshT3Snapshot(true)}
            className={cn(
              'inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 flex-1 sm:flex-initial rounded-md text-[12px] border border-border whitespace-nowrap',
              'bg-card text-foreground/80 hover:text-foreground hover:bg-accent/50 transition-colors',
              'disabled:opacity-50',
            )}
          >
            <RefreshCw size={13} className={cn(t3Refreshing && 'animate-spin')} />
            <span>刷新 T3</span>
          </button>

          <button
            type="button"
            onClick={() => setSearchDialogOpen(true)}
            className={cn(
              'inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 flex-1 sm:flex-initial rounded-md text-[12px] border border-border whitespace-nowrap',
              'bg-card text-foreground/80 hover:text-foreground hover:bg-accent/50 transition-colors',
            )}
          >
            <Search size={13} />
            <span>打开搜索</span>
          </button>
        </div>
      </header>

      {/* 跨项目固定条 */}
      <PinnedSessionBar
        items={pinnedItems}
        onOpen={handleOpenItem}
        onUnpin={(sessionId) => void handleTogglePin(sessionId)}
      />

      {/* 主列表区 */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden scrollbar-thin">
        <div className="max-w-4xl mx-auto px-3 py-4 sm:px-5 sm:py-5 space-y-5 sm:space-y-6">
          {!hasPrimaryItems && (
            <div className="flex flex-col items-center justify-center py-12 px-4 rounded-xl border border-dashed border-border bg-card/40 text-center">
              <CheckCircle2 size={24} className="text-muted-foreground/50 mb-2" />
              <div className="text-[13px] font-medium text-foreground/80">
                当前没有需要立即处理的会话
              </div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                有阻塞请求、运行中任务或新完成的会话时会自动汇总到这里
              </div>
            </div>
          )}

          {/* 1. 等我决定 */}
          {groups.blocked.length > 0 && (
            <InboxSection
              title="等我决定"
              count={groups.blocked.length}
              icon={<AlertCircle size={14} />}
              accentClass="text-amber-600 dark:text-amber-400"
            >
              {groups.blocked.map((item) => (
                <InboxRow
                  key={item.sessionId}
                  item={item}
                  isPinned={pinnedSet.has(item.sessionId)}
                  pendingActionKey={pendingActionKey}
                  onOpen={handleOpenItem}
                  onTogglePin={(id) => void handleTogglePin(id)}
                />
              ))}
            </InboxSection>
          )}

          {/* 2. 运行中 */}
          {groups.running.length > 0 && (
            <InboxSection
              title="运行中"
              count={groups.running.length}
              icon={<Loader2 size={14} className="animate-spin" />}
              accentClass="text-blue-600 dark:text-blue-400"
            >
              {groups.running.map((item) => (
                <InboxRow
                  key={item.sessionId}
                  item={item}
                  isPinned={pinnedSet.has(item.sessionId)}
                  pendingActionKey={pendingActionKey}
                  onOpen={handleOpenItem}
                  onTogglePin={(id) => void handleTogglePin(id)}
                />
              ))}
            </InboxSection>
          )}

          {/* 3. 刚完成待看 */}
          {groups.readyForReview.length > 0 && (
            <InboxSection
              title="刚完成待看"
              count={groups.readyForReview.length}
              icon={<CheckCircle2 size={14} />}
              accentClass="text-emerald-600 dark:text-emerald-400"
            >
              {groups.readyForReview.map((item) => (
                <InboxRow
                  key={item.sessionId}
                  item={item}
                  isPinned={pinnedSet.has(item.sessionId)}
                  showDismissAction
                  pendingActionKey={pendingActionKey}
                  onOpen={handleOpenItem}
                  onDismiss={(target) => void handleDismissReview(target)}
                  onTogglePin={(id) => void handleTogglePin(id)}
                />
              ))}
            </InboxSection>
          )}

          {/* 4. 静默巡检收纳区（默认折叠） */}
          <section className="rounded-lg border border-border bg-card/50 overflow-hidden">
            <button
              type="button"
              onClick={() => setAutomationsExpanded((prev) => !prev)}
              aria-expanded={automationsExpanded}
              className="w-full flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 gap-y-1 px-3 sm:px-3.5 py-2.5 text-left hover:bg-accent/40 transition-colors"
            >
              <div className="flex items-center gap-2 text-[12px] font-medium text-muted-foreground flex-shrink-0">
                {automationsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <Clock size={13} />
                <span>静默巡检收纳区</span>
                <span className="px-1.5 py-0 rounded-full text-[11px] bg-muted text-muted-foreground tabular-nums">
                  {groups.automations.length}
                </span>
              </div>
              <span className="text-[11px] text-muted-foreground/80 min-w-0">
                {automationsExpanded ? '收起' : '默认折叠 · 阻塞或运行中时自动上浮'}
              </span>
            </button>

            {automationsExpanded && (
              <div className="px-3 pb-3 pt-1 space-y-1.5 border-t border-border/60">
                {groups.automations.length === 0 ? (
                  <div className="py-4 text-center text-[12px] text-muted-foreground">
                    暂无定时巡检会话
                  </div>
                ) : (
                  groups.automations.map((item) => (
                    <InboxRow
                      key={item.sessionId}
                      item={item}
                      isPinned={pinnedSet.has(item.sessionId)}
                      pendingActionKey={pendingActionKey}
                      onOpen={handleOpenItem}
                      onTogglePin={(id) => void handleTogglePin(id)}
                    />
                  ))
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
