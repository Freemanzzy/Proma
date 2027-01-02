/**
 * PersonalProjectHubView — Proma 控制面 · Project Hub 与双轴 Progress Graph 只读看板
 *
 * 核心能力：
 * - 工作区切换（默认当前工作区）、3 个子视图（进度图 Graph / 目标演进 / 文档与概览）、远端刷新与优雅降级
 * - 双轴确定性布局：上半带 foundation 4 列网格 + 下半带 pipeline 按 stages 分列泳道
 * - 两层 SVG：底层 edges-svg（z-1）画连线箭头，顶层 edge-labels-svg（z-4）画圆角胶囊标签
 * - ResizeObserver 自动重绘连线；悬停/点击节点高亮上下游并打开右侧滑出详情抽屉
 * - 关联真实 Proma 会话一键跳转（useOpenSession），GitHub PR/Issue 安全外链打开，SSOT 文档路径一键复制
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Inbox,
  Layers,
  MessageSquare,
  Network,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import type {
  PersonalProjectGraphResponse,
  ProjectGraphBlueprint,
  ProjectGraphEdge,
  ProjectGraphEdgeType,
  ProjectGraphGithubItem,
  ProjectGraphGoalShift,
  ProjectGraphLinkItem,
  ProjectGraphNode,
  ProjectGraphNodeStatus,
  ProjectGraphStage,
  PersonalT3WatchItem,
} from '@/types/personal-control-plane'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  collectBlueprintDocs,
  computeBlockedImpactIds,
  computeConnectedSubgraph,
  computeDirectBlockersMap,
  computeSvgEdgePath,
  countGraphKpis,
  matchNodeSessions,
  nodeMatchesGraphFilter,
  resolveNodeEffectiveStatus,
  sortFoundationNodes,
  type BlueprintDocEntry,
  type EffectiveNodeStatus,
  type ProjectGraphFilter,
  type SvgEdgePathResult,
} from './personal-project-graph-layout'

type ProjectHubSubView = 'graph' | 'timeline' | 'overview'

interface StatusMeta {
  label: string
  pillClass: string
  borderClass: string
  dotClass: string
}

const STATUS_META: Record<ProjectGraphNodeStatus, StatusMeta> = {
  'waiting-me': {
    label: '等我拍板',
    pillClass: 'bg-rose-500/15 text-rose-600 dark:text-rose-400',
    borderClass: 'border-l-[3px] border-l-rose-500',
    dotClass: 'bg-rose-500',
  },
  'waiting-jimmy': {
    label: '等 Jimmy',
    pillClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
    borderClass: 'border-l-[3px] border-l-amber-500',
    dotClass: 'bg-amber-500',
  },
  'in-progress': {
    label: '推进中',
    pillClass: 'bg-blue-500/15 text-blue-600 dark:text-blue-400',
    borderClass: 'border-l-[3px] border-l-blue-500',
    dotClass: 'bg-blue-500',
  },
  shipped: {
    label: '已上线/定稿',
    pillClass: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400',
    borderClass: 'border-l-[3px] border-l-indigo-500',
    dotClass: 'bg-indigo-500',
  },
  parked: {
    label: '暂缓/待排期',
    pillClass: 'bg-slate-500/15 text-slate-600 dark:text-slate-400',
    borderClass: 'border-l-[3px] border-l-slate-400 dark:border-l-slate-500',
    dotClass: 'bg-slate-500',
  },
  superseded: {
    label: '已替代',
    pillClass: 'bg-slate-500/15 text-slate-600 dark:text-slate-400',
    borderClass: 'border-l-[3px] border-l-slate-400 dark:border-l-slate-500 border-dashed opacity-80',
    dotClass: 'bg-slate-500',
  },
}

const OWNER_LABELS: Record<string, string> = {
  freeman: '我方',
  jimmy: 'Jimmy',
  shared: '共管',
}

const EDGE_TYPE_LABELS: Record<ProjectGraphEdgeType, string> = {
  depends: '依赖',
  blocks: '阻塞',
  replaces: '替代',
  evolves: '演进',
  splits: '拆分',
}

interface ComputedSvgEdge {
  index: number
  edge: ProjectGraphEdge
  geometry: SvgEdgePathResult
}

interface EdgeCanvasState {
  width: number
  height: number
  edges: ComputedSvgEdge[]
}

const EMPTY_BLUEPRINT_TEMPLATE = `{
  "version": 1,
  "project": {
    "slug": "my-project",
    "name": "项目名称",
    "repos": [
      { "id": "main", "github": "org/repo", "role": "primary" }
    ]
  },
  "stages": [
    { "id": "s1", "title": "1. 规划", "subtitle": "需求与设计" },
    { "id": "s2", "title": "2. 实现", "subtitle": "开发与测试" },
    { "id": "s3", "title": "3. 上线", "subtitle": "灰度与运维" }
  ],
  "nodes": [
    {
      "id": "core-v2",
      "band": "foundation",
      "col": 0,
      "row": 0,
      "title": "核心架构",
      "status": "shipped",
      "owner": "shared",
      "summary": "稳定运行中的核心底座。",
      "docs": [".context/SSOT.md"],
      "keywords": ["核心"]
    }
  ],
  "edges": [],
  "goalShifts": []
}`

function formatTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = String(date.getSeconds()).padStart(2, '0')
  return `${month}-${day} ${hours}:${minutes}:${seconds}`
}

function formatShortTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${year}-${month}-${day} ${hours}:${minutes}`
}

function estimatePillWidth(label: string): number {
  let width = 18
  for (const ch of label) {
    width += ch.charCodeAt(0) > 127 ? 10.5 : 6.2
  }
  return Math.max(44, Math.ceil(width))
}

function formatOwner(owner?: string): string {
  if (!owner) return '未指定'
  return OWNER_LABELS[owner] ?? owner
}

function openExternalUrl(url?: string): void {
  if (!url) return
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed)) {
    toast.error('仅支持打开 http/https 链接')
    return
  }
  const opener = window.electronAPI?.openExternal
  if (typeof opener === 'function') {
    void opener(trimmed).catch((error) => {
      const msg = error instanceof Error ? error.message : '无法打开外部链接'
      toast.error('打开链接失败', { description: msg })
    })
    return
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer')
}

async function copyToClipboard(text: string, label = '路径'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`已复制${label}`)
  } catch {
    toast.error(`复制${label}失败`)
  }
}

function normalizeLinkItem(item: ProjectGraphLinkItem | string): ProjectGraphLinkItem {
  if (typeof item === 'string') return { label: item }
  return item
}

function getTagPillClass(tag?: string): string {
  if (!tag) return 'bg-muted text-muted-foreground'
  if (tag === '等我' || tag === 'OPEN') return 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
  if (tag === '等 Jimmy') return 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
  if (tag === 'MERGED') return 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400'
  if (tag === 'CLOSED' || tag === '暂缓') return 'bg-slate-500/15 text-slate-600 dark:text-slate-400'
  return 'bg-blue-500/15 text-blue-600 dark:text-blue-400'
}

// ── 子组件：空状态 ──

function ProjectHubEmptyState({
  workspace,
  activeRoots,
  patrolRoots,
  t3WatchCount,
  onGoInbox,
  onOpenSearch,
}: {
  workspace: AgentWorkspace | null
  activeRoots: number
  patrolRoots: number
  t3WatchCount: number
  onGoInbox: () => void
  onOpenSearch: () => void
}): React.ReactElement {
  return (
    <div className="mx-auto max-w-4xl space-y-5 pt-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">活跃主会话</div>
          <div className="mt-1 flex items-baseline gap-2 text-2xl font-bold text-foreground">
            {activeRoots}
            <span className="text-xs font-normal text-muted-foreground">
              {workspace?.name || '当前工作区'}
            </span>
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">定时巡检会话</div>
          <div className="mt-1 flex items-baseline gap-2 text-2xl font-bold text-foreground">
            {patrolRoots}
            <span className="text-xs font-normal text-muted-foreground">自动运行</span>
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">T3 活跃监视</div>
          <div className="mt-1 flex items-baseline gap-2 text-2xl font-bold text-indigo-600 dark:text-indigo-400">
            {t3WatchCount}
            <span className="text-xs font-normal text-muted-foreground">后台任务</span>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/12 px-2.5 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-400">
              <Sparkles className="size-3.5" />
              薄声明蓝图尚未建立
            </div>
            <h2 className="text-base font-semibold text-foreground">
              为「{workspace?.name || '当前工作区'}」添加项目进度图
            </h2>
            <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
              在当前工作区的{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                .context/project-graph.json
              </code>{' '}
              放入一份薄声明蓝图（只存阶段骨架、关键节点、边关系与目标变更原因），Project Hub 会自动叠加实时 GitHub PR/Issue、Proma 活跃会话与 T3 监视状态，绝不污染会话上下文。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onGoInbox}
              className="h-8 gap-1.5 text-xs"
            >
              <Inbox className="size-3.5" />
              前往收件箱
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenSearch}
              className="h-8 gap-1.5 text-xs"
            >
              <Search className="size-3.5" />
              全文搜索会话
            </Button>
          </div>
        </div>

        <div className="mt-5 overflow-hidden rounded-xl border border-border bg-muted/40">
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2 text-xs text-muted-foreground">
            <span className="font-mono">.context/project-graph.json 示例</span>
            <button
              type="button"
              onClick={() => void copyToClipboard(EMPTY_BLUEPRINT_TEMPLATE, '蓝图模板')}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted"
            >
              <Copy className="size-3" />
              复制模板
            </button>
          </div>
          <pre className="max-h-72 overflow-auto p-3.5 font-mono text-[11px] leading-relaxed text-foreground/90">
            {EMPTY_BLUEPRINT_TEMPLATE}
          </pre>
        </div>
      </div>
    </div>
  )
}

// ── 子组件：目标演进时间线 ──

function ProjectHubTimelineView({
  goalShifts,
  nodeMap,
  onJumpToNode,
}: {
  goalShifts: readonly ProjectGraphGoalShift[]
  nodeMap: ReadonlyMap<string, ProjectGraphNode>
  onJumpToNode: (nodeId: string) => void
}): React.ReactElement {
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        倒序记录项目目标转向、口径变更与模块拆分原因——点击任意条目跳回进度图并打开对应节点详情。
      </p>

      {goalShifts.length === 0 ? (
        <div className="rounded-2xl border border-border bg-card p-10 text-center text-sm text-muted-foreground">
          蓝图中尚未记录目标演进条目。
        </div>
      ) : (
        <div className="rounded-2xl border border-border bg-card px-3.5 py-2 sm:px-5">
          {goalShifts.map((shift, idx) => {
            const targetNode = nodeMap.get(shift.node)
            return (
              <div
                key={`${shift.date}-${shift.node}-${idx}`}
                className="grid grid-cols-1 gap-2 border-b border-border py-3.5 last:border-b-0 sm:grid-cols-[112px_1fr] sm:gap-4"
              >
                <div className="pt-1 font-mono text-xs text-muted-foreground">{shift.date}</div>
                <button
                  type="button"
                  onClick={() => onJumpToNode(shift.node)}
                  className="group w-full min-w-0 rounded-xl border border-border bg-background/60 px-3.5 py-3 text-left transition-colors hover:border-indigo-500/45 hover:bg-muted/35"
                >
                  <div className="mb-1 flex flex-wrap items-center gap-2 min-w-0">
                    <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-600 dark:text-indigo-400">
                      {shift.tag}
                    </span>
                    <span className="text-sm font-semibold text-foreground break-words min-w-0">{shift.title}</span>
                    <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground group-hover:text-foreground max-w-full truncate">
                      {targetNode?.title ?? shift.node}
                      <ArrowRight className="size-3 shrink-0" />
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground break-words">{shift.reason}</p>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ── 子组件：文档与概览 ──

function ProjectHubOverviewView({
  blueprint,
  blueprintDocs,
  openGithubEntries,
  t3Watches,
  copiedPath,
  onCopyDocPath,
  onJumpToNode,
  onOpenSessionById,
}: {
  blueprint: ProjectGraphBlueprint
  blueprintDocs: readonly BlueprintDocEntry[]
  openGithubEntries: readonly ProjectGraphGithubItem[]
  t3Watches: readonly PersonalT3WatchItem[]
  copiedPath: string | null
  onCopyDocPath: (docPath: string) => void
  onJumpToNode: (nodeId: string) => void
  onOpenSessionById: (sessionId: string, fallbackTitle?: string) => void
}): React.ReactElement {
  const fallbackOpenItems = React.useMemo(
    () =>
      blueprint.nodes.flatMap((node) =>
        (node.openItems ?? []).map((item) => ({
          nodeId: node.id,
          nodeTitle: node.title,
          item: normalizeLinkItem(item),
        })),
      ),
    [blueprint.nodes],
  )

  return (
    <div className="space-y-5">
      {blueprint.project.repos && blueprint.project.repos.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-xs font-medium text-muted-foreground">绑定仓库：</span>
          {blueprint.project.repos.map((repo) => (
            <button
              key={repo.id}
              type="button"
              onClick={() => openExternalUrl(`https://github.com/${repo.github}`)}
              className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 font-mono text-xs text-foreground transition-colors hover:border-indigo-500/45"
            >
              <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="break-all text-left">{repo.github}</span>
              {repo.role && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {repo.role}
                </span>
              )}
              <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <FileText className="size-4 text-indigo-500" />
              <span>引用文档总览（去重）</span>
            </div>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              {blueprintDocs.length}
            </span>
          </div>
          <div className="divide-y divide-border">
            {blueprintDocs.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                当前蓝图节点未声明关联文档路径。
              </div>
            ) : (
              blueprintDocs.map((entry) => (
                <div
                  key={entry.path}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="break-all font-mono text-xs text-foreground">{entry.path}</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {entry.nodeIds.map((nid, idx) => (
                        <button
                          key={nid}
                          type="button"
                          onClick={() => onJumpToNode(nid)}
                          className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-indigo-500/12 hover:text-indigo-600 dark:hover:text-indigo-400"
                        >
                          {entry.nodeTitles[idx] ?? nid}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onCopyDocPath(entry.path)}
                    className="h-7 shrink-0 self-start gap-1 text-[11px] sm:self-auto"
                  >
                    {copiedPath === entry.path ? (
                      <>
                        <Check className="size-3 text-indigo-500" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" />
                        复制路径
                      </>
                    )}
                  </Button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <GitPullRequest className="size-4 text-blue-500" />
              <span>GitHub Open 条目总览</span>
            </div>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              {openGithubEntries.length > 0 ? openGithubEntries.length : fallbackOpenItems.length}
            </span>
          </div>
          <div className="divide-y divide-border">
            {openGithubEntries.length > 0 ? (
              openGithubEntries.map((item) => (
                <div
                  key={item.key}
                  className="flex items-start sm:items-center justify-between gap-3 px-4 py-3 min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => openExternalUrl(item.url)}
                      className="inline-flex max-w-full min-w-0 items-start sm:items-center gap-1.5 text-left text-xs font-medium text-foreground hover:text-indigo-600 hover:underline dark:hover:text-indigo-400"
                    >
                      <span className="shrink-0 font-mono text-muted-foreground">#{item.number}</span>
                      <span className="break-words line-clamp-2 sm:line-clamp-none sm:truncate">{item.title}</span>
                      <ExternalLink className="mt-0.5 sm:mt-0 size-3 shrink-0 text-muted-foreground" />
                    </button>
                    <div className="mt-0.5 break-all font-mono text-[10.5px] text-muted-foreground">
                      {item.repo} · {item.kind.toUpperCase()}
                    </div>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
                      getTagPillClass(item.state),
                    )}
                  >
                    {item.state}
                  </span>
                </div>
              ))
            ) : fallbackOpenItems.length > 0 ? (
              fallbackOpenItems.map((entry, idx) => (
                <div
                  key={`${entry.nodeId}-${idx}`}
                  className="flex items-start sm:items-center justify-between gap-3 px-4 py-3 min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    {entry.item.url ? (
                      <button
                        type="button"
                        onClick={() => openExternalUrl(entry.item.url)}
                        className="inline-flex max-w-full min-w-0 items-start sm:items-center gap-1 text-left text-xs font-medium text-foreground hover:text-indigo-600 hover:underline dark:hover:text-indigo-400"
                      >
                        <span className="break-words line-clamp-2 sm:line-clamp-none sm:truncate">{entry.item.label}</span>
                        <ExternalLink className="mt-0.5 sm:mt-0 size-3 shrink-0 text-muted-foreground" />
                      </button>
                    ) : (
                      <div className="break-words line-clamp-2 sm:line-clamp-none sm:truncate text-xs font-medium text-foreground">
                        {entry.item.label}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => onJumpToNode(entry.nodeId)}
                      className="mt-0.5 block max-w-full truncate text-[10.5px] text-muted-foreground hover:text-foreground"
                    >
                      所属节点：{entry.nodeTitle}
                    </button>
                  </div>
                  {entry.item.tag && (
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
                        getTagPillClass(entry.item.tag),
                      )}
                    >
                      {entry.item.tag}
                    </span>
                  )}
                </div>
              ))
            ) : (
              <div className="p-6 text-center text-xs text-muted-foreground">
                暂无 Open PR / Issue（点击右上角「刷新远端」拉取最新状态）。
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Radio className="size-4 text-indigo-500" />
            <span>T3 活跃监视列表</span>
          </div>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            {t3Watches.length}
          </span>
        </div>
        <div className="divide-y divide-border">
          {t3Watches.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              当前没有活跃的 T3 监视线程。
            </div>
          ) : (
            t3Watches.map((watch) => (
              <div
                key={watch.threadId}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between min-w-0"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="break-words text-xs font-semibold text-foreground">
                      {watch.title || watch.threadId}
                    </span>
                    {watch.status && (
                      <span className="rounded-full bg-blue-500/15 px-2 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                        {watch.status}
                      </span>
                    )}
                    {(watch.pendingRequestCount ?? 0) > 0 && (
                      <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                        待确认 {watch.pendingRequestCount}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-muted-foreground">
                    <span className="break-all">{watch.threadId}</span>
                    {watch.branch && (
                      <span className="inline-flex items-center gap-1 break-all">
                        <GitBranch className="size-3 shrink-0" />
                        {watch.branch}
                      </span>
                    )}
                    <span>登记 {formatShortTime(watch.registeredAt)}</span>
                  </div>
                  {watch.note && <p className="break-words text-xs text-muted-foreground">{watch.note}</p>}
                </div>
                {watch.parentSessionId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onOpenSessionById(watch.parentSessionId, watch.title)}
                    className="h-7 shrink-0 self-start gap-1 text-[11px] sm:self-auto"
                  >
                    <MessageSquare className="size-3" />
                    打开父会话
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  )
}

// ── 子组件：右侧滑出详情抽屉 ──

function ProjectNodeDetailDrawer({
  node,
  effective,
  blueprint,
  nodeMap,
  stageMap,
  matchedSessions,
  nodeShifts,
  copiedPath,
  onClose,
  onSelectNode,
  onOpenSession,
  onCopyDocPath,
}: {
  node: ProjectGraphNode
  effective?: EffectiveNodeStatus
  blueprint: ProjectGraphBlueprint
  nodeMap: ReadonlyMap<string, ProjectGraphNode>
  stageMap: ReadonlyMap<string, ProjectGraphStage>
  matchedSessions: readonly AgentSessionMeta[]
  nodeShifts: readonly ProjectGraphGoalShift[]
  copiedPath: string | null
  onClose: () => void
  onSelectNode: (nodeId: string) => void
  onOpenSession: (session: AgentSessionMeta) => void
  onCopyDocPath: (docPath: string) => void
}): React.ReactElement {
  const liveOpen = (effective?.boundItems ?? []).filter((item) => item.state === 'OPEN')
  const liveOpenUrls = new Set(liveOpen.map((item) => item.url))
  const blueprintOpen = (node.openItems ?? [])
    .map(normalizeLinkItem)
    .filter((item) => !item.url || !liveOpenUrls.has(item.url))

  const liveDone = (effective?.boundItems ?? []).filter(
    (item) => item.state === 'MERGED' || item.state === 'CLOSED',
  )
  const blueprintShipped = (node.shippedItems ?? []).map(normalizeLinkItem)
  const shippedUrls = new Set(blueprintShipped.map((item) => item.url).filter(Boolean))
  const extraLiveDone = liveDone.filter((item) => !shippedUrls.has(item.url))

  const upstream = blueprint.edges
    .filter((e) => e.to === node.id)
    .map((e) => ({ edge: e, peer: nodeMap.get(e.from) }))
    .filter((x): x is { edge: ProjectGraphEdge; peer: ProjectGraphNode } => Boolean(x.peer))

  const downstream = blueprint.edges
    .filter((e) => e.from === node.id)
    .map((e) => ({ edge: e, peer: nodeMap.get(e.to) }))
    .filter((x): x is { edge: ProjectGraphEdge; peer: ProjectGraphNode } => Boolean(x.peer))

  const drawer = (
    <>
      <div
        data-personal-drawer-backdrop="true"
        className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px] transition-opacity"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-label={`节点详情：${node.title}`}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[100vw] sm:w-[min(460px,92vw)] sm:max-w-[460px] flex-col border-l border-border bg-card shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="min-w-0">
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                  STATUS_META[node.status].pillClass,
                )}
              >
                {STATUS_META[node.status].label}
              </span>
              <span className="rounded-md bg-muted px-2 py-0.5 text-[10.5px] text-muted-foreground">
                {node.band === 'foundation'
                  ? '基础/演进'
                  : stageMap.get(node.stage ?? '')?.title ?? '业务主链路'}
              </span>
              <span className="rounded-md bg-muted px-2 py-0.5 text-[10.5px] text-muted-foreground">
                负责：{formatOwner(node.owner)}
              </span>
            </div>
            <h2 className="break-words text-base font-bold leading-snug text-foreground">{node.title}</h2>
            <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
              {node.code || node.id}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onClose}
            className="h-9 w-9 sm:h-8 sm:w-8 shrink-0 p-0"
            aria-label="关闭抽屉"
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto overflow-x-hidden px-4 py-4 sm:px-5">
          <div className="space-y-2">
            <p className="break-words text-xs leading-relaxed text-foreground/90">{node.summary}</p>
            {effective?.githubMergedHint && (
              <div className="flex items-center gap-1.5 rounded-lg border border-indigo-500/25 bg-indigo-500/10 px-3 py-2 text-xs text-indigo-700 dark:text-indigo-300">
                <CheckCircle2 className="size-3.5 shrink-0" />
                <span>实时状态叠加：{effective.githubMergedHint}</span>
              </div>
            )}
          </div>

          {(liveOpen.length > 0 || blueprintOpen.length > 0) && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                当前卡点 / Open PR &amp; Issue
              </h3>
              <div className="space-y-1.5">
                {liveOpen.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => openExternalUrl(item.url)}
                      className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      <span className="truncate">
                        {item.kind === 'pr' ? 'PR' : 'Issue'} #{item.number} {item.title}
                      </span>
                      <ExternalLink className="size-3 shrink-0" />
                    </button>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
                        getTagPillClass(item.state),
                      )}
                    >
                      {item.state}
                    </span>
                  </div>
                ))}

                {blueprintOpen.map((item, idx) => (
                  <div
                    key={`open-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs"
                  >
                    {item.url ? (
                      <button
                        type="button"
                        onClick={() => openExternalUrl(item.url)}
                        className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        <span className="truncate">{item.label}</span>
                        <ExternalLink className="size-3 shrink-0" />
                      </button>
                    ) : (
                      <span className="truncate text-foreground">{item.label}</span>
                    )}
                    {item.tag && (
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
                          getTagPillClass(item.tag),
                        )}
                      >
                        {item.tag}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {(blueprintShipped.length > 0 || extraLiveDone.length > 0) && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                已交付里程碑 / PR
              </h3>
              <div className="space-y-1.5">
                {blueprintShipped.map((item, idx) => (
                  <div
                    key={`ship-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs"
                  >
                    {item.url ? (
                      <button
                        type="button"
                        onClick={() => openExternalUrl(item.url)}
                        className="inline-flex min-w-0 items-center gap-1.5 text-left text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        <span className="truncate">{item.label}</span>
                        <ExternalLink className="size-3 shrink-0" />
                      </button>
                    ) : (
                      <span className="min-w-0 break-words text-foreground">{item.label}</span>
                    )}
                  </div>
                ))}

                {extraLiveDone.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => openExternalUrl(item.url)}
                      className="inline-flex min-w-0 items-center gap-1.5 text-left text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      <span className="truncate">
                        {item.kind === 'pr' ? 'PR' : 'Issue'} #{item.number} {item.title}
                      </span>
                      <ExternalLink className="size-3 shrink-0" />
                    </button>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold',
                        getTagPillClass(item.state),
                      )}
                    >
                      {item.state}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              上游依赖 / 下游影响
            </h3>
            {upstream.length === 0 && downstream.length === 0 ? (
              <div className="text-xs text-muted-foreground">暂无上下游连线</div>
            ) : (
              <div className="space-y-1.5">
                {upstream.map(({ edge, peer }, idx) => (
                  <button
                    key={`up-${peer.id}-${idx}`}
                    type="button"
                    onClick={() => onSelectNode(peer.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left text-xs transition-colors hover:border-indigo-500/45 hover:bg-muted/40"
                  >
                    <span className="truncate">
                      <span className="text-muted-foreground">← 上游：</span>
                      <strong className="font-semibold text-foreground">{peer.title}</strong>
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                      {edge.label || EDGE_TYPE_LABELS[edge.type]}
                    </span>
                  </button>
                ))}
                {downstream.map(({ edge, peer }, idx) => (
                  <button
                    key={`down-${peer.id}-${idx}`}
                    type="button"
                    onClick={() => onSelectNode(peer.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left text-xs transition-colors hover:border-indigo-500/45 hover:bg-muted/40"
                  >
                    <span className="truncate">
                      <span className="text-muted-foreground">→ 下游：</span>
                      <strong className="font-semibold text-foreground">{peer.title}</strong>
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded px-1.5 py-0.5 text-[10.5px]',
                        edge.type === 'blocks'
                          ? 'bg-rose-500/15 font-medium text-rose-600 dark:text-rose-400'
                          : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {edge.label || EDGE_TYPE_LABELS[edge.type]}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              关联的真实 Proma 活跃会话（{matchedSessions.length}）
            </h3>
            {matchedSessions.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                当前工作区活跃主会话未按关键词命中（可通过全局全文检索补充查找）。
              </div>
            ) : (
              <div className="space-y-1.5">
                {matchedSessions.slice(0, 10).map((session) => (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => onOpenSession(session)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left transition-colors hover:border-indigo-500/45 hover:bg-muted/40"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-foreground">
                        {session.title}
                      </div>
                      <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">
                        {formatShortTime(session.updatedAt)} · {session.id.slice(0, 8)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {session.sourceAutomationId && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          巡检
                        </span>
                      )}
                      <ArrowRight className="size-3.5 text-muted-foreground" />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>

          {node.docs && node.docs.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                关联 SSOT / RFC 文档
              </h3>
              <div className="space-y-1.5">
                {node.docs.map((docPath) => (
                  <div
                    key={docPath}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2"
                  >
                    <span className="break-all font-mono text-[11px] text-muted-foreground">
                      {docPath}
                    </span>
                    <button
                      type="button"
                      onClick={() => onCopyDocPath(docPath)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[10.5px] text-foreground transition-colors hover:bg-muted"
                      title="复制文档路径"
                    >
                      {copiedPath === docPath ? (
                        <>
                          <Check className="size-3 text-indigo-500" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="size-3" />
                          复制
                        </>
                      )}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {nodeShifts.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                目标变更记录
              </h3>
              <div className="space-y-1.5">
                {nodeShifts.map((shift, idx) => (
                  <div
                    key={`${shift.date}-${idx}`}
                    className="space-y-1 rounded-lg border border-border bg-background/60 px-3 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                        {shift.date}
                      </span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {shift.tag}
                      </span>
                      <strong className="font-semibold text-foreground">{shift.title}</strong>
                    </div>
                    <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                      {shift.reason}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </aside>
    </>
  )

  return typeof document !== 'undefined' ? createPortal(drawer, document.body) : drawer
}

// ── 主视图：PersonalProjectHubView ──

export function PersonalProjectHubView(): React.ReactElement {
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const sessions = useAtomValue(agentSessionsAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setSearchDialogOpen = useSetAtom(searchDialogOpenAtom)
  const openSession = useOpenSession()

  const markerIdPrefix = React.useId().replace(/:/g, '')

  const [selectedWorkspaceId, setSelectedWorkspaceId] = React.useState<string | null>(
    () => currentWorkspaceId ?? workspaces[0]?.id ?? null,
  )
  const [subView, setSubView] = React.useState<ProjectHubSubView>('graph')
  const [graphFilter, setGraphFilter] = React.useState<ProjectGraphFilter>('all')
  const [selectedNodeId, setSelectedNodeId] = React.useState<string | null>(null)
  const [hoveredNodeId, setHoveredNodeId] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [response, setResponse] = React.useState<PersonalProjectGraphResponse | null>(null)
  const [ipcError, setIpcError] = React.useState<string | null>(null)
  const [copiedPath, setCopiedPath] = React.useState<string | null>(null)

  const requestSeqRef = React.useRef(0)
  const graphInnerRef = React.useRef<HTMLDivElement | null>(null)
  const pipelineGridRef = React.useRef<HTMLDivElement | null>(null)
  const nodeCardMapRef = React.useRef<Map<string, HTMLButtonElement>>(new Map())

  const [edgeCanvas, setEdgeCanvas] = React.useState<EdgeCanvasState>({
    width: 0,
    height: 0,
    edges: [],
  })

  // 工作区列表延迟就绪时同步默认选中的工作区
  React.useEffect(() => {
    if (workspaces.length === 0) return
    if (selectedWorkspaceId && workspaces.some((ws) => ws.id === selectedWorkspaceId)) return
    setSelectedWorkspaceId(currentWorkspaceId ?? workspaces[0]!.id)
  }, [workspaces, currentWorkspaceId, selectedWorkspaceId])

  const selectedWorkspace: AgentWorkspace | null = React.useMemo(() => {
    if (workspaces.length === 0) return null
    return workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? workspaces[0] ?? null
  }, [workspaces, selectedWorkspaceId])

  const loadProjectGraph = React.useCallback(
    async (workspaceSlug: string, refreshRemote = false): Promise<void> => {
      const seq = ++requestSeqRef.current
      if (refreshRemote) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setIpcError(null)

      const fetcher = window.electronAPI?.getPersonalProjectGraph
      if (typeof fetcher !== 'function') {
        if (seq === requestSeqRef.current) {
          setResponse({
            exists: false,
            workspaceSlug,
            remoteError: '当前环境未挂载 Project Hub 数据通道',
          })
          setLoading(false)
          setRefreshing(false)
        }
        return
      }

      try {
        const result = await fetcher({ workspaceSlug, refreshRemote })
        if (seq !== requestSeqRef.current) return
        setResponse(result)
      } catch (error) {
        if (seq !== requestSeqRef.current) return
        const message = error instanceof Error ? error.message : '加载项目进度图失败'
        setIpcError(message)
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [],
  )

  React.useEffect(() => {
    if (!selectedWorkspace) return
    setSelectedNodeId(null)
    setHoveredNodeId(null)
    setGraphFilter('all')
    void loadProjectGraph(selectedWorkspace.slug, false)
  }, [selectedWorkspace, loadProjectGraph])

  // Escape 关闭抽屉
  React.useEffect(() => {
    if (!selectedNodeId) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setSelectedNodeId(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [selectedNodeId])

  const blueprint: ProjectGraphBlueprint | undefined = response?.exists ? response.blueprint : undefined
  const githubItems = response?.githubItems
  const t3Watches = response?.t3Watches ?? []

  const workspaceSessionStats = React.useMemo(() => {
    if (!selectedWorkspace) {
      return { activeRoots: 0, patrolRoots: 0 }
    }
    const wsSessions = sessions.filter(
      (s) =>
        s.workspaceId === selectedWorkspace.id &&
        !s.archived &&
        !s.isDraft &&
        !s.parentSessionId &&
        !s.sourceDelegationId &&
        !s.explorationParentSessionId,
    )
    const patrolRoots = wsSessions.filter((s) => Boolean(s.sourceAutomationId)).length
    return {
      activeRoots: wsSessions.length,
      patrolRoots,
    }
  }, [sessions, selectedWorkspace])

  const effectiveMap = React.useMemo(() => {
    const map = new Map<string, EffectiveNodeStatus>()
    if (!blueprint) return map
    for (const node of blueprint.nodes) {
      map.set(node.id, resolveNodeEffectiveStatus(node, githubItems, blueprint.project.repos))
    }
    return map
  }, [blueprint, githubItems])

  const effectiveNodes = React.useMemo(() => {
    if (!blueprint) return [] as ProjectGraphNode[]
    return blueprint.nodes.map((node) => {
      const eff = effectiveMap.get(node.id)
      return eff && eff.status !== node.status ? { ...node, status: eff.status } : node
    })
  }, [blueprint, effectiveMap])

  const nodeMap = React.useMemo(() => {
    const map = new Map<string, ProjectGraphNode>()
    for (const node of effectiveNodes) {
      map.set(node.id, node)
    }
    return map
  }, [effectiveNodes])

  const stageMap = React.useMemo(() => {
    const map = new Map<string, ProjectGraphStage>()
    for (const stage of blueprint?.stages ?? []) {
      map.set(stage.id, stage)
    }
    return map
  }, [blueprint])

  const foundationNodes = React.useMemo(
    () => sortFoundationNodes(effectiveNodes),
    [effectiveNodes],
  )

  const pipelineNodesByStage = React.useMemo(() => {
    const map = new Map<string, ProjectGraphNode[]>()
    if (!blueprint) return map
    for (const stage of blueprint.stages) {
      map.set(stage.id, [])
    }
    for (const node of effectiveNodes) {
      if (node.band !== 'pipeline') continue
      const targetStage = node.stage ?? blueprint.stages[0]?.id
      if (!targetStage) continue
      const list = map.get(targetStage)
      if (list) list.push(node)
      else map.set(targetStage, [node])
    }
    return map
  }, [blueprint, effectiveNodes])

  const kpis = React.useMemo(() => countGraphKpis(effectiveNodes), [effectiveNodes])

  const blockedImpactIds = React.useMemo(
    () => (blueprint ? computeBlockedImpactIds(effectiveNodes, blueprint.edges) : new Set<string>()),
    [blueprint, effectiveNodes],
  )

  const directBlockersMap = React.useMemo(
    () => (blueprint ? computeDirectBlockersMap(effectiveNodes, blueprint.edges) : new Map<string, ProjectGraphNode[]>()),
    [blueprint, effectiveNodes],
  )

  const nodeSessionsMap = React.useMemo(() => {
    const map = new Map<string, AgentSessionMeta[]>()
    if (!blueprint || !selectedWorkspace) return map
    for (const node of blueprint.nodes) {
      map.set(node.id, matchNodeSessions(node, sessions, selectedWorkspace.id))
    }
    return map
  }, [blueprint, sessions, selectedWorkspace])

  const focusNodeId = hoveredNodeId ?? selectedNodeId
  const connectedSubgraph = React.useMemo(() => {
    if (!blueprint || !focusNodeId) return null
    return computeConnectedSubgraph(blueprint.edges, focusNodeId)
  }, [blueprint, focusNodeId])

  const sortedGoalShifts = React.useMemo(() => {
    if (!blueprint) return []
    return blueprint.goalShifts
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => b.item.date.localeCompare(a.item.date) || a.idx - b.idx)
      .map((entry) => entry.item)
  }, [blueprint])

  const blueprintDocs = React.useMemo(
    () => (blueprint ? collectBlueprintDocs(blueprint) : []),
    [blueprint],
  )

  const openGithubEntries = React.useMemo(() => {
    if (!githubItems) return [] as ProjectGraphGithubItem[]
    return Object.values(githubItems)
      .filter((item) => item.state === 'OPEN')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number)
  }, [githubItems])

  const openPrCount = React.useMemo(() => {
    if (openGithubEntries.length > 0) {
      return openGithubEntries.filter((item) => item.kind === 'pr').length
    }
    return (blueprint?.nodes ?? []).reduce(
      (sum, node) => sum + (node.openItems?.length ?? 0),
      0,
    )
  }, [openGithubEntries, blueprint])

  // 重新计算两层 SVG 连线与胶囊标签几何坐标
  const recomputeEdges = React.useCallback(() => {
    const inner = graphInnerRef.current
    const pipelineGrid = pipelineGridRef.current
    if (!inner || !blueprint) {
      setEdgeCanvas({ width: 0, height: 0, edges: [] })
      return
    }

    const innerRect = inner.getBoundingClientRect()
    if (innerRect.width <= 0 || innerRect.height <= 0) return

    const pipelineRect = pipelineGrid?.getBoundingClientRect()
    const gutterY = pipelineRect ? pipelineRect.top - innerRect.top - 20 : innerRect.height * 0.36
    const bottomArcY = pipelineRect ? pipelineRect.bottom - innerRect.top + 18 : innerRect.height - 22

    const computed: ComputedSvgEdge[] = []
    blueprint.edges.forEach((edge, index) => {
      const fromEl = nodeCardMapRef.current.get(edge.from)
      const toEl = nodeCardMapRef.current.get(edge.to)
      if (!fromEl || !toEl) return

      const fromBox = fromEl.getBoundingClientRect()
      const toBox = toEl.getBoundingClientRect()

      const geometry = computeSvgEdgePath(
        {
          x: fromBox.left - innerRect.left,
          y: fromBox.top - innerRect.top,
          width: fromBox.width,
          height: fromBox.height,
        },
        {
          x: toBox.left - innerRect.left,
          y: toBox.top - innerRect.top,
          width: toBox.width,
          height: toBox.height,
        },
        edge.type,
        gutterY,
        bottomArcY,
      )
      computed.push({ index, edge, geometry })
    })

    setEdgeCanvas({
      width: Math.round(innerRect.width),
      height: Math.round(innerRect.height),
      edges: computed,
    })
  }, [blueprint])

  React.useLayoutEffect(() => {
    if (subView !== 'graph' || !blueprint) return
    let rafId = window.requestAnimationFrame(recomputeEdges)

    const scheduleRecompute = (): void => {
      window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(recomputeEdges)
    }

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleRecompute)
      if (graphInnerRef.current) observer.observe(graphInnerRef.current)
      if (pipelineGridRef.current) observer.observe(pipelineGridRef.current)
    }
    window.addEventListener('resize', scheduleRecompute)

    return () => {
      window.cancelAnimationFrame(rafId)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleRecompute)
    }
  }, [subView, blueprint, effectiveNodes, recomputeEdges])

  const registerNodeRef = React.useCallback(
    (nodeId: string) => (el: HTMLButtonElement | null) => {
      if (el) {
        nodeCardMapRef.current.set(nodeId, el)
      } else {
        nodeCardMapRef.current.delete(nodeId)
      }
    },
    [],
  )

  const handleCopyDocPath = React.useCallback((docPath: string) => {
    void copyToClipboard(docPath, '文档路径')
    setCopiedPath(docPath)
    window.setTimeout(() => {
      setCopiedPath((prev) => (prev === docPath ? null : prev))
    }, 1500)
  }, [])

  const handleJumpToNode = React.useCallback((nodeId: string) => {
    setSubView('graph')
    setGraphFilter('all')
    setSelectedNodeId(nodeId)
    setHoveredNodeId(null)
  }, [])

  const handleOpenSessionById = React.useCallback(
    (sessionId: string, fallbackTitle?: string) => {
      const target = sessions.find((s) => s.id === sessionId)
      openSession('agent', sessionId, target?.title || fallbackTitle || '会话')
    },
    [sessions, openSession],
  )

  const selectedNode = selectedNodeId ? nodeMap.get(selectedNodeId) ?? null : null
  const selectedNodeEffective = selectedNode ? effectiveMap.get(selectedNode.id) : undefined
  const selectedNodeShifts = React.useMemo(
    () => (selectedNode ? sortedGoalShifts.filter((g) => g.node === selectedNode.id) : []),
    [selectedNode, sortedGoalShifts],
  )

  const waitingMeCodes = React.useMemo(
    () => effectiveNodes.filter((n) => n.status === 'waiting-me').map((n) => n.code).filter(Boolean).slice(0, 3).join(' '),
    [effectiveNodes],
  )
  const waitingJimmyCodes = React.useMemo(
    () => effectiveNodes.filter((n) => n.status === 'waiting-jimmy').map((n) => n.code).filter(Boolean).slice(0, 3).join(' '),
    [effectiveNodes],
  )

  const filterChips: Array<{ id: ProjectGraphFilter; label: string; dotClass?: string }> = React.useMemo(
    () => [
      { id: 'all', label: `全部节点 (${effectiveNodes.length})` },
      { id: 'blocker', label: '只看卡点', dotClass: 'bg-rose-500' },
      { id: 'waiting-me', label: '等我', dotClass: 'bg-rose-500' },
      { id: 'waiting-jimmy', label: '等 Jimmy', dotClass: 'bg-amber-500' },
      { id: 'in-progress', label: '推进中', dotClass: 'bg-blue-500' },
      { id: 'shipped', label: '已上线', dotClass: 'bg-indigo-500' },
      { id: 'evo', label: 'v1→v2 / 暂缓', dotClass: 'bg-slate-500' },
    ],
    [effectiveNodes.length],
  )

  const minGraphWidth = React.useMemo(() => {
    const stageCount = blueprint?.stages.length ?? 6
    return Math.max(1180, stageCount * 195)
  }, [blueprint?.stages.length])

  const renderNodeCard = (node: ProjectGraphNode): React.ReactElement => {
    const statusMeta = STATUS_META[node.status]
    const eff = effectiveMap.get(node.id)
    const matchedSessions = nodeSessionsMap.get(node.id) ?? []
    const openCount = (eff?.openGithubCount ?? 0) > 0
      ? eff!.openGithubCount
      : (node.openItems?.length ?? 0)
    const isImpacted = blockedImpactIds.has(node.id)
    const directBlockers = directBlockersMap.get(node.id) ?? []
    const blockerTag = directBlockers[0]?.code || directBlockers[0]?.title || '上游卡点'
    const isSelected = selectedNodeId === node.id

    let isDimmed = false
    if (connectedSubgraph) {
      isDimmed = !connectedSubgraph.relatedNodeIds.has(node.id)
    } else if (graphFilter !== 'all') {
      isDimmed = !nodeMatchesGraphFilter(node, graphFilter)
    }

    return (
      <button
        key={node.id}
        ref={registerNodeRef(node.id)}
        type="button"
        data-node-id={node.id}
        onClick={() => setSelectedNodeId(node.id)}
        onMouseEnter={() => {
          if (!selectedNodeId) setHoveredNodeId(node.id)
        }}
        onMouseLeave={() => {
          if (!selectedNodeId) setHoveredNodeId(null)
        }}
        className={cn(
          'relative z-[2] w-full rounded-xl border border-border bg-card px-3 py-2.5 text-left text-foreground transition-[transform,border-color,opacity,box-shadow,background-color] duration-150',
          'hover:-translate-y-[1px] hover:border-indigo-500/45 hover:bg-muted/30 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40',
          statusMeta.borderClass,
          isSelected && 'border-indigo-500 ring-2 ring-indigo-500/25',
          isDimmed && 'opacity-25',
        )}
      >
        <div className="mb-1.5 flex items-center justify-between gap-1.5">
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap',
              statusMeta.pillClass,
            )}
          >
            {eff?.githubMergedHint && <CheckCircle2 className="size-2.5" />}
            {statusMeta.label}
          </span>
          {node.code && (
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {node.code}
            </span>
          )}
        </div>

        <div className="mb-1 text-[12.5px] font-semibold leading-snug text-foreground">
          {node.title}
        </div>

        <div className="flex items-center justify-between gap-1 text-[10.5px] text-muted-foreground">
          <span className="truncate">负责：{formatOwner(node.owner)}</span>
          <span className="shrink-0">
            {openCount > 0 ? `待处理 ${openCount} · ` : ''}
            {matchedSessions.length > 0 ? `会话 ${matchedSessions.length}` : '无活跃会话'}
          </span>
        </div>

        {eff?.githubMergedHint && (
          <div className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-400">
            <Check className="size-2.5" />
            {eff.githubMergedHint}
          </div>
        )}

        {isImpacted && (
          <div className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400">
            <AlertTriangle className="size-2.5 shrink-0" />
            <span className="truncate">受上游 {blockerTag} 阻塞影响</span>
          </div>
        )}
      </button>
    )
  }

  return (
    <div
      data-personal-project-hub-view="true"
      className="flex h-full w-full max-w-full flex-col overflow-hidden overflow-x-hidden bg-background text-foreground"
    >
      {/* 顶栏 */}
      <header className="relative flex shrink-0 flex-wrap items-center justify-between gap-2.5 sm:gap-3 border-b border-border bg-card/80 px-3 py-3 sm:px-5 sm:pb-3 sm:pt-7 backdrop-blur-md">
        <div className="titlebar-drag-region absolute inset-0 z-0" />

        <div className="titlebar-no-drag relative z-[1] flex w-full flex-col gap-2.5 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-3 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
              <Network className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                  {blueprint?.project.name || selectedWorkspace?.name || 'Project Hub'}
                </h1>
                {blueprint?.project.snapshotAt && (
                  <span className="hidden rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground sm:inline-block shrink-0">
                    蓝图 {blueprint.project.snapshotAt.slice(0, 16).replace('T', ' ')}
                  </span>
                )}
              </div>
              <p className="break-words text-[11px] text-muted-foreground">
                项目进度控制面 · 只读进度图与实时叠加
                {response?.fetchedAt ? ` · 已同步 ${formatTimestamp(response.fetchedAt)}` : ''}
              </p>
            </div>
          </div>

          {workspaces.length > 0 && selectedWorkspace && (
            <Select
              value={selectedWorkspace.id}
              onValueChange={(value) => setSelectedWorkspaceId(value)}
            >
              <SelectTrigger className="h-9 w-full sm:h-8 sm:w-[190px] bg-background text-xs">
                <SelectValue placeholder="选择工作区" />
              </SelectTrigger>
              <SelectContent>
                {workspaces.map((ws) => (
                  <SelectItem key={ws.id} value={ws.id} className="text-xs">
                    {ws.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <nav
          className="titlebar-no-drag relative z-[1] flex w-full sm:w-auto items-center gap-1 rounded-lg border border-border bg-muted/50 p-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x max-w-full"
          style={{ WebkitOverflowScrolling: 'touch' }}
          role="tablist"
          aria-label="项目视图切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'graph'}
            onClick={() => setSubView('graph')}
            className={cn(
              'inline-flex flex-1 sm:flex-initial shrink-0 items-center justify-center gap-1 sm:gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 min-h-[34px] sm:min-h-0 text-xs font-medium transition-colors',
              subView === 'graph'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Layers className="size-3.5" />
            <span className="sm:hidden">进度图</span>
            <span className="hidden sm:inline">进度图 Graph</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'timeline'}
            onClick={() => setSubView('timeline')}
            className={cn(
              'inline-flex flex-1 sm:flex-initial shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 min-h-[34px] sm:min-h-0 text-xs font-medium transition-colors',
              subView === 'timeline'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Clock className="size-3.5" />
            目标演进
            {sortedGoalShifts.length > 0 && (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {sortedGoalShifts.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'overview'}
            onClick={() => setSubView('overview')}
            className={cn(
              'inline-flex flex-1 sm:flex-initial shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 min-h-[34px] sm:min-h-0 text-xs font-medium transition-colors',
              subView === 'overview'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <FileText className="size-3.5" />
            文档与概览
            {(blueprintDocs.length > 0 || openGithubEntries.length > 0 || t3Watches.length > 0) && (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {blueprintDocs.length}
              </span>
            )}
          </button>
        </nav>

        <div className="titlebar-no-drag relative z-[1] flex w-full sm:w-auto items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!selectedWorkspace || loading || refreshing}
            onClick={() => {
              if (selectedWorkspace) {
                void loadProjectGraph(selectedWorkspace.slug, true)
              }
            }}
            className="h-9 w-full sm:h-8 sm:w-auto gap-1.5 text-xs"
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
            {refreshing ? '刷新中...' : '刷新远端'}
          </Button>
        </div>
      </header>

      {/* 优雅降级 / 异常提示条 */}
      {(response?.remoteError || response?.error || ipcError) && (
        <div className="shrink-0 border-b border-amber-500/25 bg-amber-500/10 px-3 sm:px-5 py-2 text-xs text-amber-800 dark:text-amber-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span className="break-words">
                {ipcError
                  ? `读取进度图异常：${ipcError}`
                  : response?.error
                    ? `蓝图解析提示：${response.error}`
                    : `远端状态已降级为本地蓝图快照：${response?.remoteError}`}
              </span>
            </div>
            {selectedWorkspace && (
              <button
                type="button"
                onClick={() => void loadProjectGraph(selectedWorkspace.slug, true)}
                className="font-medium underline underline-offset-2 hover:opacity-80"
              >
                重试
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主滚动区域 */}
      <main className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 sm:px-5 sm:py-4">
        <div className="mx-auto max-w-[1520px] pb-10">
          {loading && !response ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card/50 text-sm text-muted-foreground">
              <RefreshCw className="size-5 animate-spin text-indigo-500" />
              <span>正在加载工作区项目进度图...</span>
            </div>
          ) : !blueprint ? (
            <ProjectHubEmptyState
              workspace={selectedWorkspace}
              activeRoots={workspaceSessionStats.activeRoots}
              patrolRoots={workspaceSessionStats.patrolRoots}
              t3WatchCount={t3Watches.length}
              onGoInbox={() => setActiveView('inbox')}
              onOpenSearch={() => setSearchDialogOpen(true)}
            />
          ) : subView === 'graph' ? (
            <div className="space-y-3.5">
              {/* 顶部 KPI 汇总条 */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">等我拍板</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-rose-600 dark:text-rose-400">
                    {kpis.waitingMe}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      {waitingMeCodes || '阻塞全局'}
                    </span>
                  </div>
                </div>

                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">等 Jimmy</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-amber-700 dark:text-amber-400">
                    {kpis.waitingJimmy}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      {waitingJimmyCodes || '待决策/评审'}
                    </span>
                  </div>
                </div>

                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">推进中</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-blue-600 dark:text-blue-400">
                    {kpis.inProgress}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      {openPrCount > 0 ? `${openPrCount} 项待审` : '进行中'}
                    </span>
                  </div>
                </div>

                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">已上线</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-indigo-600 dark:text-indigo-400">
                    {kpis.shipped}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      共 {kpis.total} 节点
                    </span>
                  </div>
                </div>

                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">活跃会话</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-foreground">
                    {workspaceSessionStats.activeRoots}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      含 {workspaceSessionStats.patrolRoots} 条巡检
                    </span>
                  </div>
                </div>

                <div className="min-w-0 rounded-xl border border-border bg-card px-3.5 py-2.5">
                  <div className="text-[11px] text-muted-foreground">T3 监视</div>
                  <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xl font-bold tracking-tight text-foreground">
                    {t3Watches.length}
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      {t3Watches.some((w) => (w.pendingRequestCount ?? 0) > 0)
                        ? '含待确认'
                        : '只读快照'}
                    </span>
                  </div>
                </div>
              </div>

              {/* 筛选 Chips + 图例 */}
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 min-w-0">
                <div
                  className="flex w-full sm:w-auto items-center gap-1.5 overflow-x-auto flex-nowrap sm:flex-wrap touch-pan-x pb-1 sm:pb-0 scrollbar-thin"
                  style={{ WebkitOverflowScrolling: 'touch' }}
                >
                  {filterChips.map((chip) => {
                    const active = graphFilter === chip.id
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => {
                          setGraphFilter(chip.id)
                          setSelectedNodeId(null)
                          setHoveredNodeId(null)
                        }}
                        className={cn(
                          'inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-2.5 py-1 min-h-[32px] sm:min-h-0 text-[11.5px] transition-colors',
                          active
                            ? 'border-indigo-500/50 bg-indigo-500/12 font-semibold text-indigo-600 dark:text-indigo-400'
                            : 'border-border bg-card text-muted-foreground hover:border-indigo-500/35 hover:text-foreground',
                        )}
                      >
                        {chip.dotClass && (
                          <span className={cn('inline-block size-1.5 rounded-full', chip.dotClass)} />
                        )}
                        {chip.label}
                      </button>
                    )
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-3.5 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block w-5 border-t-2 border-muted-foreground/50" />
                    依赖上游 → 下游
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block w-5 border-t-2 border-dashed border-indigo-500/70" />
                    演进 / 替代 / 拆分
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block w-5 border-t-2 border-dashed border-rose-500/85" />
                    阻塞传导
                  </span>
                </div>
              </div>

              {/* 双轴确定性画布 + 两层 SVG */}
              <div
                className="relative overflow-x-auto overflow-y-hidden touch-pan-x touch-pan-y rounded-2xl border border-border bg-card/60 px-3 sm:px-4 pb-12 pt-4"
                style={{ WebkitOverflowScrolling: 'touch' }}
              >
                <div
                  ref={graphInnerRef}
                  className="relative"
                  style={{ minWidth: `${minGraphWidth}px` }}
                >
                  {/* 底层 SVG：连线箭头 (z-1) */}
                  <svg
                    className="pointer-events-none absolute inset-0 z-[1] overflow-visible"
                    width={edgeCanvas.width || '100%'}
                    height={edgeCanvas.height || '100%'}
                    viewBox={
                      edgeCanvas.width > 0 && edgeCanvas.height > 0
                        ? `0 0 ${edgeCanvas.width} ${edgeCanvas.height}`
                        : undefined
                    }
                    aria-hidden="true"
                  >
                    <defs>
                      <marker
                        id={`${markerIdPrefix}-arr-default`}
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0.5 L6.5,3.5 L0,6.5 z" className="fill-muted-foreground/60" />
                      </marker>
                      <marker
                        id={`${markerIdPrefix}-arr-evolve`}
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0.5 L6.5,3.5 L0,6.5 z" className="fill-indigo-500/75 dark:fill-indigo-400/75" />
                      </marker>
                      <marker
                        id={`${markerIdPrefix}-arr-block`}
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0.5 L6.5,3.5 L0,6.5 z" className="fill-rose-600/90 dark:fill-rose-500/90" />
                      </marker>
                    </defs>

                    {edgeCanvas.edges.map(({ index, edge, geometry }) => {
                      const isHighlighted = connectedSubgraph?.relatedEdgeIndices.has(index) ?? false
                      let isDimmed = false
                      if (connectedSubgraph) {
                        isDimmed = !isHighlighted
                      } else if (graphFilter !== 'all') {
                        const fromNode = nodeMap.get(edge.from)
                        const toNode = nodeMap.get(edge.to)
                        const hit =
                          (fromNode && nodeMatchesGraphFilter(fromNode, graphFilter)) ||
                          (toNode && nodeMatchesGraphFilter(toNode, graphFilter))
                        isDimmed = !hit
                      }

                      const markerUrl =
                        edge.type === 'blocks'
                          ? `url(#${markerIdPrefix}-arr-block)`
                          : edge.type === 'depends'
                            ? `url(#${markerIdPrefix}-arr-default)`
                            : `url(#${markerIdPrefix}-arr-evolve)`

                      const strokeClass =
                        edge.type === 'blocks'
                          ? 'stroke-rose-600/85 dark:stroke-rose-500/85'
                          : edge.type === 'depends'
                            ? 'stroke-muted-foreground/45'
                            : 'stroke-indigo-500/60 dark:stroke-indigo-400/60'

                      const dashArray =
                        edge.type === 'blocks'
                          ? '4 3'
                          : edge.type === 'depends'
                            ? undefined
                            : '5 4'

                      return (
                        <path
                          key={`${edge.from}-${edge.to}-${index}`}
                          d={geometry.d}
                          fill="none"
                          strokeDasharray={dashArray}
                          strokeWidth={isHighlighted ? 2.6 : edge.type === 'blocks' ? 2 : 1.7}
                          markerEnd={markerUrl}
                          className={cn(
                            'transition-[opacity,stroke-width] duration-150',
                            strokeClass,
                            isDimmed && 'opacity-15',
                            isHighlighted && 'opacity-100',
                          )}
                        />
                      )
                    })}
                  </svg>

                  {/* 上半带：Foundation 4 列网格 */}
                  {foundationNodes.length > 0 && (
                    <div className="mb-11">
                      <div className="relative z-[2] mb-2.5 flex items-center gap-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                        <span>基础设施与演进</span>
                        <span className="h-px flex-1 bg-border" />
                      </div>
                      <div className="relative z-[2] grid grid-cols-4 gap-x-12 gap-y-5">
                        {foundationNodes.map((node) => renderNodeCard(node))}
                      </div>
                    </div>
                  )}

                  {/* 下半带：Pipeline 按 stages 分列泳道 */}
                  <div>
                    <div className="relative z-[2] mb-2.5 flex items-center gap-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      <span>业务主链路（左 → 右 · 环节位置与阻塞传导）</span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                    <div
                      ref={pipelineGridRef}
                      className="relative z-[2] grid items-start gap-3.5"
                      style={{
                        gridTemplateColumns: `repeat(${Math.max(1, blueprint.stages.length)}, minmax(180px, 1fr))`,
                      }}
                    >
                      {blueprint.stages.map((stage) => {
                        const stageNodes = pipelineNodesByStage.get(stage.id) ?? []
                        return (
                          <div
                            key={stage.id}
                            data-stage-id={stage.id}
                            className="flex min-h-[280px] flex-col gap-3 rounded-xl border border-dashed border-border bg-muted/35 p-2.5"
                          >
                            <div className="border-b border-border pb-1.5">
                              <div className="text-xs font-semibold text-foreground">
                                {stage.title}
                              </div>
                              {stage.subtitle && (
                                <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                                  {stage.subtitle}
                                </div>
                              )}
                            </div>
                            {stageNodes.map((node) => renderNodeCard(node))}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {/* 顶层 SVG：圆角胶囊边标签 (z-4)，永不被卡片遮挡 */}
                  <svg
                    className="pointer-events-none absolute inset-0 z-[4] overflow-visible"
                    width={edgeCanvas.width || '100%'}
                    height={edgeCanvas.height || '100%'}
                    viewBox={
                      edgeCanvas.width > 0 && edgeCanvas.height > 0
                        ? `0 0 ${edgeCanvas.width} ${edgeCanvas.height}`
                        : undefined
                    }
                    aria-hidden="true"
                  >
                    {edgeCanvas.edges.map(({ index, edge, geometry }) => {
                      if (!edge.label) return null
                      const isHighlighted = connectedSubgraph?.relatedEdgeIndices.has(index) ?? false
                      const alwaysShowPill =
                        edge.type === 'blocks' ||
                        edge.type === 'replaces' ||
                        edge.type === 'splits'
                      if (!alwaysShowPill && !isHighlighted) return null

                      let opacity = 1
                      if (connectedSubgraph) {
                        opacity = isHighlighted ? 1 : 0.14
                      } else if (graphFilter !== 'all') {
                        const fromNode = nodeMap.get(edge.from)
                        const toNode = nodeMap.get(edge.to)
                        const hit =
                          (fromNode && nodeMatchesGraphFilter(fromNode, graphFilter)) ||
                          (toNode && nodeMatchesGraphFilter(toNode, graphFilter))
                        opacity = hit ? 1 : 0.16
                      }

                      const pillWidth = estimatePillWidth(edge.label)
                      const isBlock = edge.type === 'blocks'

                      return (
                        <g
                          key={`lbl-${edge.from}-${edge.to}-${index}`}
                          style={{ opacity, transition: 'opacity 150ms ease' }}
                        >
                          <rect
                            x={geometry.labelX - pillWidth / 2}
                            y={geometry.labelY - 9}
                            width={pillWidth}
                            height={18}
                            rx={9}
                            strokeWidth={0.9}
                            className={cn(
                              'fill-card',
                              isBlock ? 'stroke-rose-500/80' : 'stroke-border',
                            )}
                            fillOpacity={0.95}
                          />
                          <text
                            x={geometry.labelX}
                            y={geometry.labelY + 3.5}
                            textAnchor="middle"
                            className={cn(
                              'text-[9.5px] font-semibold',
                              isBlock
                                ? 'fill-rose-600 dark:fill-rose-400'
                                : 'fill-muted-foreground',
                            )}
                          >
                            {edge.label}
                          </text>
                        </g>
                      )
                    })}
                  </svg>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-[11px] sm:text-[11.5px] leading-relaxed text-muted-foreground">
                <span className="hidden sm:inline">
                  提示：悬停预览上下游链路，点击节点锁定高亮并打开右侧抽屉（含 PR/Issue、关联 Proma 会话、SSOT 文档与变更记录）。
                </span>
                <span className="sm:hidden">
                  提示：左右拖动查看全部节点，点击节点查看详情与关联会话。
                </span>
                <span>只读视图 · 不修改任何仓库或会话历史</span>
              </div>
            </div>
          ) : subView === 'timeline' ? (
            <ProjectHubTimelineView
              goalShifts={sortedGoalShifts}
              nodeMap={nodeMap}
              onJumpToNode={handleJumpToNode}
            />
          ) : (
            <ProjectHubOverviewView
              blueprint={blueprint}
              blueprintDocs={blueprintDocs}
              openGithubEntries={openGithubEntries}
              t3Watches={t3Watches}
              copiedPath={copiedPath}
              onCopyDocPath={handleCopyDocPath}
              onJumpToNode={handleJumpToNode}
              onOpenSessionById={handleOpenSessionById}
            />
          )}
        </div>
      </main>

      {/* 右侧滑出详情抽屉 */}
      {selectedNode && blueprint && (
        <ProjectNodeDetailDrawer
          node={selectedNode}
          effective={selectedNodeEffective}
          blueprint={blueprint}
          nodeMap={nodeMap}
          stageMap={stageMap}
          matchedSessions={nodeSessionsMap.get(selectedNode.id) ?? []}
          nodeShifts={selectedNodeShifts}
          copiedPath={copiedPath}
          onClose={() => setSelectedNodeId(null)}
          onSelectNode={(nodeId) => setSelectedNodeId(nodeId)}
          onOpenSession={(session) => openSession('agent', session.id, session.title)}
          onCopyDocPath={handleCopyDocPath}
        />
      )}
    </div>
  )
}
