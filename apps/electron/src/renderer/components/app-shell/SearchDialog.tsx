/**
 * SearchDialog - 全局搜索 Dialog
 *
 * 浮动搜索面板，支持：
 * - Agent 模式优先使用 SQLite FTS5 全文索引（180ms 防抖自动搜索 + 回车即搜 + 过滤条）
 * - 无 FTS5 能力时无缝回退既有 JSONL 搜索（searchAgentSessionMessages）
 * - Chat 模式保持原有手动触发与消息内容搜索逻辑
 * - 标题匹配 + 消息内容匹配统一渲染，匹配文字高亮
 * - 键盘导航（上下箭头选择 + Enter 打开结果 + Esc 关闭）与 MiniMap 悬停预览
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import {
  Search,
  X,
  MessageSquare,
  Bot,
  Archive,
  Loader2,
  Clock,
  RefreshCw,
} from 'lucide-react'
import { Dialog, DialogContent, DialogPortal, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { conversationsAtom, channelsAtom } from '@/atoms/chat-atoms'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  agentChannelIdAtom,
  agentPendingPromptAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { appModeAtom } from '@/atoms/app-mode'
import { useOpenSession } from '@/hooks/useOpenSession'
import { useCreateSession } from '@/hooks/useCreateSession'
import { sessionHoverPreviewEnabledAtom } from '@/atoms/ui-preferences'
import {
  SessionMiniMapPopover,
  useSessionMiniMapHover,
} from '@/components/session-preview/SessionMiniMapPopover'
import type {
  MessageSearchResult,
  AgentMessageSearchResult,
} from '@proma/shared'
import { findBestSearchMatch } from '@proma/shared'
import type { PersonalSearchResponse } from '../../../types/personal-control-plane'

/** 标题搜索结果项 */
interface TitleResult {
  id: string
  title: string
  type: 'chat' | 'agent'
  workspaceId?: string
  isAutomation?: boolean
  archived?: boolean
  updatedAt: number
}

/** 内容搜索结果项（统一格式） */
interface ContentResult {
  id: string
  title: string
  type: 'chat' | 'agent'
  workspaceId?: string
  isAutomation?: boolean
  messageId: string
  snippet: string
  matchStart: number
  matchLength: number
  archived?: boolean
  updatedAt?: number
}

type SearchResult = TitleResult | ContentResult

interface FtsSearchMeta {
  elapsedMs: number
  totalIndexedMessages: number
  indexedSessions: number
  indexState: PersonalSearchResponse['indexState']
}

const FTS_DEBOUNCE_MS = 180

function isContentResult(result: SearchResult): result is ContentResult {
  return 'snippet' in result
}

function formatMonthDayTime(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 高亮文本中的匹配部分 */
function HighlightText({ text, query }: { text: string; query: string }): React.ReactElement {
  const match = findBestSearchMatch(text, query)
  if (!match) return <>{text}</>

  const before = text.slice(0, match.matchStart)
  const matchedText = text.slice(match.matchStart, match.matchStart + match.matchLength)
  const after = text.slice(match.matchStart + match.matchLength)

  return (
    <>
      {before}
      <mark className="bg-primary/20 text-foreground rounded-sm px-0.5">{matchedText}</mark>
      {after}
    </>
  )
}

/** 高亮 snippet 中的匹配部分（使用预计算位置，缺失时回退文本匹配） */
function HighlightSnippet({ snippet, matchStart, matchLength, query }: {
  snippet: string
  matchStart: number
  matchLength: number
  query: string
}): React.ReactElement {
  if (matchStart < 0 || matchLength <= 0 || matchStart >= snippet.length) {
    return <HighlightText text={snippet} query={query} />
  }

  const before = snippet.slice(0, matchStart)
  const match = snippet.slice(matchStart, matchStart + matchLength)
  const after = snippet.slice(matchStart + matchLength)

  return (
    <>
      {before}
      <mark className="bg-primary/20 text-foreground rounded-sm px-0.5">{match}</mark>
      {after}
    </>
  )
}

function SearchResultIcon({ result }: { result: SearchResult }): React.ReactElement {
  return result.type === 'chat' ? (
    <MessageSquare size={14} className="flex-shrink-0 text-foreground/40" />
  ) : (
    <Bot size={14} className="flex-shrink-0 text-blue-500/70" />
  )
}

interface SearchResultRowProps {
  result: SearchResult
  index: number
  isSelected: boolean
  committedQuery: string
  miniMapDisabled?: boolean
  getAgentWorkspaceName: (sessionId: string, workspaceId?: string) => string | undefined
  onSelect: (result: SearchResult) => void
  onHover: (index: number) => void
}

function SearchResultRow({
  result,
  index,
  isSelected,
  committedQuery,
  miniMapDisabled,
  getAgentWorkspaceName,
  onSelect,
  onHover,
}: SearchResultRowProps): React.ReactElement {
  const preview = useSessionMiniMapHover(400, miniMapDisabled)
  const isContent = isContentResult(result)
  const wsName = result.type === 'agent'
    ? getAgentWorkspaceName(result.id, result.workspaceId)
    : undefined
  const timeText = formatMonthDayTime(result.updatedAt)

  return (
    <>
      <button
        ref={preview.setAnchorRef}
        data-index={index}
        onClick={() => onSelect(result)}
        onMouseEnter={() => {
          onHover(index)
          preview.handleMouseEnter()
        }}
        onMouseLeave={preview.handleMouseLeave}
        className={cn(
          'w-full min-w-0 px-3 sm:px-4 py-2.5 sm:py-2 text-left transition-colors',
          isContent ? 'flex flex-col gap-0.5' : 'flex items-center gap-2.5',
          isSelected
            ? 'bg-primary/10'
            : 'hover:bg-foreground/[0.04]',
          result.archived && 'opacity-60'
        )}
      >
        <div className="flex items-center gap-2 min-w-0 w-full">
          <SearchResultIcon result={result} />
          <span className="flex-1 min-w-0 truncate text-[13px] text-foreground/85">
            {isContent ? result.title : <HighlightText text={result.title} query={committedQuery} />}
          </span>
          {wsName && (
            <span className="flex-shrink-0 px-1.5 py-0 rounded-full bg-foreground/[0.06] text-[10px] leading-4 text-foreground/50 font-medium truncate max-w-[72px] sm:max-w-[96px]">
              {wsName}
            </span>
          )}
          {result.isAutomation && (
            <span className="inline-flex items-center gap-0.5 flex-shrink-0 px-1.5 py-0 rounded bg-muted text-[10px] leading-4 text-muted-foreground">
              <Clock size={9} />
              <span>定时任务</span>
            </span>
          )}
          {result.archived && (
            <Archive size={12} className="flex-shrink-0 text-foreground/30" />
          )}
          {timeText && (
            <span className="flex-shrink-0 text-[11px] text-muted-foreground/70 tabular-nums">
              {timeText}
            </span>
          )}
        </div>
        {isContent && (
          <div className="pl-[22px] w-full min-w-0 text-[12px] text-foreground/55 line-clamp-2 break-words sm:line-clamp-none sm:truncate">
            <HighlightSnippet
              snippet={result.snippet}
              matchStart={result.matchStart}
              matchLength={result.matchLength}
              query={committedQuery}
            />
          </div>
        )}
      </button>
      <SessionMiniMapPopover
        target={{
          type: result.type,
          sessionId: result.id,
          title: result.title,
          workspaceName: wsName,
        }}
        anchorRef={preview.anchorRef}
        open={preview.isOpen}
        isLeaving={preview.isLeaving}
        onMouseEnter={preview.handlePanelMouseEnter}
        onMouseLeave={preview.handlePanelMouseLeave}
      />
    </>
  )
}

export function SearchDialog(): React.ReactElement {
  const [open, setOpen] = useAtom(searchDialogOpenAtom)
  const conversations = useAtomValue(conversationsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const sessionHoverPreviewEnabled = useAtomValue(sessionHoverPreviewEnabledAtom)
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const channels = useAtomValue(channelsAtom)
  const appMode = useAtomValue(appModeAtom)
  const currentAgentChannelId = useAtomValue(agentChannelIdAtom)
  const setAgentPendingPrompt = useSetAtom(agentPendingPromptAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const openSession = useOpenSession()
  const { createAgent } = useCreateSession()

  const workspaceNameMap = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const w of agentWorkspaces) map.set(w.id, w.name)
    return map
  }, [agentWorkspaces])

  const agentSessionMap = React.useMemo(() => {
    const map = new Map<string, (typeof agentSessions)[number]>()
    for (const s of agentSessions) map.set(s.id, s)
    return map
  }, [agentSessions])

  const conversationMap = React.useMemo(() => {
    const map = new Map<string, (typeof conversations)[number]>()
    for (const c of conversations) map.set(c.id, c)
    return map
  }, [conversations])

  const getAgentWorkspaceName = React.useCallback(
    (sessionId: string, workspaceId?: string): string | undefined => {
      const resolvedWorkspaceId = workspaceId ?? agentSessionMap.get(sessionId)?.workspaceId
      if (!resolvedWorkspaceId) return undefined
      return workspaceNameMap.get(resolvedWorkspaceId)
    },
    [agentSessionMap, workspaceNameMap],
  )

  // query：输入框当前值（实时跟随用户）
  // committedQuery：已执行搜索的查询词，用于结果高亮与 Enter 语义判断
  const [query, setQuery] = React.useState('')
  const [committedQuery, setCommittedQuery] = React.useState('')
  const [committedFilterSignature, setCommittedFilterSignature] = React.useState('')
  const [titleResults, setTitleResults] = React.useState<TitleResult[]>([])
  const [contentResults, setContentResults] = React.useState<ContentResult[]>([])
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const [hasSearched, setHasSearched] = React.useState(false)
  const [compositionVersion, setCompositionVersion] = React.useState(0)

  // Agent 模式过滤条状态
  const [selectedWorkspaceId, setSelectedWorkspaceId] = React.useState('')
  const [hideAutomations, setHideAutomations] = React.useState(true)
  const [includeArchived, setIncludeArchived] = React.useState(false)
  const [rootOnly, setRootOnly] = React.useState(true)
  const [ftsMeta, setFtsMeta] = React.useState<FtsSearchMeta | null>(null)
  const [rebuildingIndex, setRebuildingIndex] = React.useState(false)
  const [rebuildNotice, setRebuildNotice] = React.useState<string | null>(null)

  const inputRef = React.useRef<HTMLInputElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const isComposingRef = React.useRef(false)
  // 用 ref 持有当前请求的 token，发起新请求时使旧请求结果作废
  const searchTokenRef = React.useRef(0)
  const debounceTimerRef = React.useRef<number | null>(null)

  const hasFtsSearch = typeof window.electronAPI?.searchPersonalSessionsFts === 'function'
  const hasRebuildIndex = typeof window.electronAPI?.rebuildPersonalSearchIndex === 'function'
  const filterSignature = appMode === 'agent'
    ? `${selectedWorkspaceId}|${hideAutomations ? 1 : 0}|${includeArchived ? 1 : 0}|${rootOnly ? 1 : 0}`
    : ''

  const clearPendingDebounce = React.useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
  }, [])

  const matchesAgentFilters = React.useCallback(
    (session: {
      workspaceId?: string
      archived?: boolean
      sourceAutomationId?: string
      automationGraduated?: boolean
      parentSessionId?: string
    }): boolean => {
      if (selectedWorkspaceId && session.workspaceId !== selectedWorkspaceId) return false
      if (!includeArchived && session.archived) return false
      if (hideAutomations && session.sourceAutomationId && !session.automationGraduated) return false
      if (rootOnly && session.parentSessionId) return false
      return true
    },
    [selectedWorkspaceId, includeArchived, hideAutomations, rootOnly],
  )

  const handleInputChange = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value)
  }, [])

  const handleCompositionStart = React.useCallback(() => {
    isComposingRef.current = true
  }, [])

  const handleCompositionEnd = React.useCallback(() => {
    isComposingRef.current = false
    setCompositionVersion((v) => v + 1)
  }, [])

  const handleClearQuery = React.useCallback(() => {
    clearPendingDebounce()
    setQuery('')
    setCommittedQuery('')
    setTitleResults([])
    setContentResults([])
    setHasSearched(false)
    setSelectedIndex(0)
    setFtsMeta(null)
    searchTokenRef.current += 1
    setLoading(false)
    inputRef.current?.focus()
  }, [clearPendingDebounce])

  /**
   * 执行一次搜索：标题前端过滤 + 内容主进程 IPC 并行调用。
   * Agent 模式优先走 FTS5 索引，不可用或失败时回退既有 searchAgentSessionMessages。
   */
  const runSearch = React.useCallback(async (overrideQuery?: string) => {
    clearPendingDebounce()
    const q = (overrideQuery ?? query).trim()
    if (!q || q.length < 2) {
      setTitleResults([])
      setContentResults([])
      setHasSearched(false)
      setCommittedQuery('')
      setFtsMeta(null)
      return
    }

    const token = ++searchTokenRef.current
    setCommittedQuery(q)
    setCommittedFilterSignature(filterSignature)
    setHasSearched(true)
    setLoading(true)
    setSelectedIndex(0)

    const isChatMode = appMode === 'chat'
    const isAgentMode = appMode === 'agent'
    const matchesTitle = (title: string): boolean => findBestSearchMatch(title, q) !== null
    const titles: TitleResult[] = (isChatMode
      ? conversations
        .filter((c) => matchesTitle(c.title))
        .map((c) => ({
          id: c.id,
          title: c.title,
          type: 'chat' as const,
          archived: c.archived,
          updatedAt: c.updatedAt,
        }))
      : isAgentMode
        ? agentSessions
          .filter((s) => matchesAgentFilters(s) && matchesTitle(s.title))
          .map((s) => ({
            id: s.id,
            title: s.title,
            type: 'agent' as const,
            workspaceId: s.workspaceId,
            isAutomation: Boolean(s.sourceAutomationId && !s.automationGraduated),
            archived: s.archived,
            updatedAt: s.updatedAt,
          }))
        : [])
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 20)

    setTitleResults(titles)

    try {
      if (isChatMode) {
        setFtsMeta(null)
        const chatResults = await window.electronAPI.searchConversationMessages(q)
        if (token !== searchTokenRef.current) return

        const titleIds = new Set(titles.map((t) => t.id))
        const chatContent: ContentResult[] = (chatResults as MessageSearchResult[])
          .filter((r) => !titleIds.has(r.conversationId))
          .map((r) => ({
            id: r.conversationId,
            title: r.conversationTitle,
            type: 'chat' as const,
            messageId: r.messageId,
            snippet: r.snippet,
            matchStart: r.matchStart,
            matchLength: r.matchLength,
            archived: r.archived,
            updatedAt: conversationMap.get(r.conversationId)?.updatedAt,
          }))
        setContentResults(chatContent)
        return
      }

      if (isAgentMode) {
        const ftsFn = window.electronAPI?.searchPersonalSessionsFts
        if (typeof ftsFn === 'function') {
          try {
            const response = await ftsFn({
              query: q,
              workspaceId: selectedWorkspaceId || undefined,
              includeArchived,
              hideAutomations,
              rootOnly,
              limit: 40,
            })
            if (token !== searchTokenRef.current) return

            setFtsMeta({
              elapsedMs: response.elapsedMs,
              totalIndexedMessages: response.totalIndexedMessages,
              indexedSessions: response.indexedSessions,
              indexState: response.indexState,
            })

            const mergedTitles = [...titles]
            const titleIds = new Set(mergedTitles.map((t) => t.id))
            const agentContent: ContentResult[] = []

            for (let idx = 0; idx < response.hits.length; idx += 1) {
              const hit = response.hits[idx]!
              const meta = agentSessionMap.get(hit.sessionId)
              const isAutomation = Boolean(
                (hit.sourceAutomationId ?? meta?.sourceAutomationId) && !meta?.automationGraduated,
              )

              if (hit.role === 'title') {
                if (!titleIds.has(hit.sessionId)) {
                  titleIds.add(hit.sessionId)
                  mergedTitles.push({
                    id: hit.sessionId,
                    title: hit.sessionTitle || meta?.title || '未命名会话',
                    type: 'agent',
                    workspaceId: hit.workspaceId ?? meta?.workspaceId,
                    isAutomation,
                    archived: hit.archived ?? meta?.archived,
                    updatedAt: hit.updatedAt || meta?.updatedAt || 0,
                  })
                }
                continue
              }

              if (titleIds.has(hit.sessionId)) continue

              agentContent.push({
                id: hit.sessionId,
                title: hit.sessionTitle || meta?.title || '未命名会话',
                type: 'agent',
                workspaceId: hit.workspaceId ?? meta?.workspaceId,
                isAutomation,
                messageId: hit.messageId ?? `${hit.sessionId}-${idx}`,
                snippet: hit.snippet,
                matchStart: hit.matchStart,
                matchLength: hit.matchLength,
                archived: hit.archived ?? meta?.archived,
                updatedAt: hit.updatedAt || meta?.updatedAt,
              })
            }

            if (mergedTitles.length !== titles.length) {
              mergedTitles.sort((a, b) => b.updatedAt - a.updatedAt)
              setTitleResults(mergedTitles.slice(0, 20))
            }
            setContentResults(agentContent)
            return
          } catch (ftsError) {
            console.warn('[搜索] FTS5 搜索失败，回退旧版消息检索:', ftsError)
            if (token !== searchTokenRef.current) return
            setFtsMeta(null)
          }
        } else {
          setFtsMeta(null)
        }

        // 无缝回退原有 Agent 消息搜索
        const agentResults = await window.electronAPI.searchAgentSessionMessages(q)
        if (token !== searchTokenRef.current) return

        const titleIds = new Set(titles.map((t) => t.id))
        const agentContent: ContentResult[] = (agentResults as AgentMessageSearchResult[])
          .filter((r) => {
            if (titleIds.has(r.sessionId)) return false
            const meta = agentSessionMap.get(r.sessionId)
            return matchesAgentFilters({
              workspaceId: meta?.workspaceId,
              archived: r.archived ?? meta?.archived,
              sourceAutomationId: meta?.sourceAutomationId,
              automationGraduated: meta?.automationGraduated,
              parentSessionId: meta?.parentSessionId,
            })
          })
          .map((r) => {
            const meta = agentSessionMap.get(r.sessionId)
            return {
              id: r.sessionId,
              title: r.sessionTitle,
              type: 'agent' as const,
              workspaceId: meta?.workspaceId,
              isAutomation: Boolean(meta?.sourceAutomationId && !meta?.automationGraduated),
              messageId: r.messageId,
              snippet: r.snippet,
              matchStart: r.matchStart,
              matchLength: r.matchLength,
              archived: r.archived,
              updatedAt: meta?.updatedAt,
            }
          })

        setContentResults(agentContent)
      }
    } catch (error) {
      console.error('[搜索] 内容搜索失败:', error)
      if (token === searchTokenRef.current) setContentResults([])
    } finally {
      if (token === searchTokenRef.current) setLoading(false)
    }
  }, [
    clearPendingDebounce,
    query,
    appMode,
    conversations,
    agentSessions,
    matchesAgentFilters,
    conversationMap,
    agentSessionMap,
    selectedWorkspaceId,
    includeArchived,
    hideAutomations,
    rootOnly,
    filterSignature,
  ])

  // Agent FTS5 模式下启用 180ms 防抖自动搜索（过滤条件变更也会自动刷新）
  React.useEffect(() => {
    if (!open || appMode !== 'agent' || !hasFtsSearch) return
    if (isComposingRef.current) return

    const trimmed = query.trim()
    if (trimmed.length < 2) {
      clearPendingDebounce()
      searchTokenRef.current += 1
      setTitleResults([])
      setContentResults([])
      setHasSearched(false)
      setCommittedQuery('')
      setFtsMeta(null)
      setLoading(false)
      return
    }

    clearPendingDebounce()
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null
      void runSearch(trimmed)
    }, FTS_DEBOUNCE_MS)

    return clearPendingDebounce
  }, [
    open,
    appMode,
    hasFtsSearch,
    query,
    selectedWorkspaceId,
    hideAutomations,
    includeArchived,
    rootOnly,
    compositionVersion,
    clearPendingDebounce,
    runSearch,
  ])

  const handleRebuildIndex = React.useCallback(async () => {
    const rebuildFn = window.electronAPI?.rebuildPersonalSearchIndex
    if (typeof rebuildFn !== 'function' || rebuildingIndex) return

    setRebuildingIndex(true)
    setRebuildNotice('正在重建索引...')
    try {
      const result = await rebuildFn()
      setFtsMeta({
        elapsedMs: result.elapsedMs,
        totalIndexedMessages: result.indexedMessages,
        indexedSessions: result.indexedSessions,
        indexState: 'ready',
      })
      setRebuildNotice(`已重建 ${result.indexedSessions} 会话 · ${result.indexedMessages} 条 (${result.elapsedMs} ms)`)
      if (query.trim().length >= 2) {
        void runSearch(query.trim())
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : ''
      const isDenied = /denied|forbidden|403|not allowed|禁止|拒绝|不支持|remote/i.test(rawMessage)
      const notice = isDenied
        ? '当前环境不支持重建索引（请在桌面端操作）'
        : rawMessage || '当前环境不支持重建索引'
      setRebuildNotice(notice)
      toast.info(notice)
    } finally {
      setRebuildingIndex(false)
    }
  }, [rebuildingIndex, query, runSearch])

  const handleAgentSearch = React.useCallback(async () => {
    const q = query.trim()
    if (!q) return

    const deepseekChannel = channels.find(
      (c) => c.enabled && c.models.some((m) => m.id === 'deepseek-v4-flash' && m.enabled)
    )
    const channelId = deepseekChannel?.id ?? currentAgentChannelId ?? undefined

    const configDir = import.meta.env.DEV ? '.proma-dev' : '.proma'
    const prompt = `请帮我在 Proma 的全部会话历史中搜索与以下描述相关的内容：

"${q}"

搜索范围：
- Chat 会话消息文件：~/${configDir}/conversations/ 目录下所有 .jsonl 文件
- Agent 会话消息文件：~/${configDir}/agent-sessions/ 目录下所有 .jsonl 文件

要求：
1. 理解用户描述的语义，不要求关键词完全匹配，根据内容相关性判断
2. 找到相关会话后，给出会话标题、相关内容摘要，以及文件路径
3. 按相关性排序，最相关的结果排在最前面`

    const sessionId = await createAgent({ channelId })
    if (!sessionId) return

    setAgentPendingPrompt({ sessionId, message: prompt })
    setOpen(false)
    setActiveView('conversations')
  }, [query, channels, currentAgentChannelId, createAgent, setAgentPendingPrompt, setOpen, setActiveView])

  // 全部结果列表（标题在前、内容在后）
  const allResults = React.useMemo<SearchResult[]>(
    () => [...titleResults, ...contentResults],
    [titleResults, contentResults]
  )

  // 导航到对话/会话
  const navigateToResult = React.useCallback((result: TitleResult | ContentResult) => {
    setOpen(false)
    setActiveView('conversations')

    if (result.type === 'chat') {
      const conv = conversationMap.get(result.id)
      const title = conv?.title ?? result.title
      openSession('chat', result.id, title)
    } else {
      const session = agentSessionMap.get(result.id)
      const title = session?.title ?? result.title
      openSession('agent', result.id, title)
    }
  }, [setOpen, setActiveView, openSession, conversationMap, agentSessionMap])

  /**
   * Enter 键语义：
   * - 输入法 composition 中 → 让浏览器处理（确认候选词），不做任何事
   * - 用户改了搜索词、或还没搜过 → 立即触发搜索（取消防抖等待）
   * - 否则（搜索词未变且有结果）→ 打开当前选中项
   */
  const handleKeyDown = React.useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (isComposingRef.current) return
      e.preventDefault()
      const trimmed = query.trim()
      const isDirty = trimmed !== committedQuery || filterSignature !== committedFilterSignature
      if (isDirty || !hasSearched) {
        void runSearch(trimmed)
      } else if (allResults[selectedIndex]) {
        navigateToResult(allResults[selectedIndex]!)
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => Math.min(prev + 1, Math.max(allResults.length - 1, 0)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) => Math.max(prev - 1, 0))
    }
  }, [query, committedQuery, filterSignature, committedFilterSignature, hasSearched, allResults, selectedIndex, runSearch, navigateToResult])

  // 自动滚动选中项到可视区域
  React.useEffect(() => {
    const list = listRef.current
    if (!list) return
    const selected = list.querySelector(`[data-index="${selectedIndex}"]`)
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  // 切换 Chat/Agent 模式时立即使在途请求失效，避免旧模式结果覆盖当前视图
  React.useEffect(() => {
    clearPendingDebounce()
    searchTokenRef.current += 1
    setLoading(false)
    setTitleResults([])
    setContentResults([])
    setHasSearched(false)
    setCommittedQuery('')
    setCommittedFilterSignature('')
    setFtsMeta(null)
  }, [appMode, clearPendingDebounce])

  // 打开时重置状态并聚焦
  React.useEffect(() => {
    if (open) {
      clearPendingDebounce()
      searchTokenRef.current += 1
      setQuery('')
      setCommittedQuery('')
      setCommittedFilterSignature('')
      setTitleResults([])
      setContentResults([])
      setHasSearched(false)
      setSelectedIndex(0)
      setLoading(false)
      setFtsMeta(null)
      setRebuildNotice(null)
      setTimeout(() => inputRef.current?.focus(), 50)
    } else {
      clearPendingDebounce()
    }
  }, [open, clearPendingDebounce])

  const trimmedQuery = query.trim()
  const canSearch = trimmedQuery.length >= 2 && !loading
  const isQueryDirty = trimmedQuery !== committedQuery || filterSignature !== committedFilterSignature

  const indexStatusText = React.useMemo(() => {
    if (rebuildNotice) return rebuildNotice
    if (!ftsMeta) return null
    if (ftsMeta.indexState === 'rebuilding') return '正在重建索引...'
    if (ftsMeta.indexState === 'indexing') {
      return `${ftsMeta.elapsedMs} ms · 正在索引（已索引 ${ftsMeta.totalIndexedMessages} 条）`
    }
    return `${ftsMeta.elapsedMs} ms · 已索引 ${ftsMeta.totalIndexedMessages} 条`
  }, [rebuildNotice, ftsMeta])

  return (
    <Dialog open={open} onOpenChange={setOpen} modal={false}>
      {/* 非交互式背景遮罩：modal=false 时 Radix 不渲染原生 overlay（避免拦截 hover 预览的事件），
       * 这里手动通过 DialogPortal 在 document.body 渲染一个 pointer-events-none 的 blur 层——
       * Portal 是关键：直接渲染会被父级 stacking context（如 MainContentPanel）困住，导致只覆盖到
       * 左侧栏；用 Portal 后 fixed inset-0 真正覆盖整个视口。
       * z-[99] 在 DialogContent (z-[100]) 之下，在所有 app 内容之上。
       */}
      {open && (
        <DialogPortal>
          <div
            aria-hidden
            className="fixed inset-0 z-[99] bg-black/40 pointer-events-none animate-in fade-in-0 duration-150"
          />
        </DialogPortal>
      )}
      <DialogContent
        hideClose
        className="flex flex-col w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] max-h-[85dvh] sm:w-[min(56rem,calc(100vw_-_2rem))] sm:max-w-[calc(100vw_-_2rem)] sm:max-h-none p-0 gap-0 overflow-hidden"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">搜索对话</DialogTitle>
        {/* 搜索输入框 */}
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 px-3 py-2.5 sm:px-4 sm:py-3 border-b border-border/50">
          <div className="flex items-center gap-2 min-w-0 flex-1 basis-full sm:basis-auto">
            <Search size={16} className="text-foreground/40 flex-shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={handleInputChange}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onKeyDown={handleKeyDown}
              placeholder={
                appMode === 'agent' && hasFtsSearch
                  ? '输入关键词自动检索，或按 Enter 立即搜索'
                  : '输入关键词，按 Enter 或点击搜索'
              }
              className="min-w-0 flex-1 bg-transparent text-base sm:text-sm text-foreground placeholder:text-foreground/40 outline-none"
            />
            {query && (
              <button
                onClick={handleClearQuery}
                title="清空"
                className="p-1 sm:p-0.5 rounded text-foreground/30 hover:text-foreground/60 transition-colors"
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 ml-auto sm:ml-0">
            <button
              onClick={() => void runSearch()}
              disabled={!canSearch}
              className={cn(
                'flex shrink-0 items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-1 min-h-[34px] sm:min-h-0 rounded text-[12px] font-medium transition-colors',
                canSearch
                  ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                  : 'bg-foreground/[0.06] text-foreground/30 cursor-not-allowed'
              )}
            >
              {loading ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
              <span>搜索</span>
            </button>
            <button
              onClick={() => void handleAgentSearch()}
              disabled={trimmedQuery.length < 2}
              title="适合在精准搜索找不到的情况下使用，Agent 会帮助你搜索整个 Proma 会话空间"
              className={cn(
                'flex shrink-0 items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-1 min-h-[34px] sm:min-h-0 rounded text-[12px] font-medium transition-colors',
                trimmedQuery.length >= 2
                  ? 'bg-blue-500/10 text-blue-500 hover:bg-blue-500/20'
                  : 'bg-foreground/[0.06] text-foreground/30 cursor-not-allowed'
              )}
            >
              <Bot size={12} />
              <span>Agent 搜索</span>
            </button>
          </div>
        </div>

        {/* Agent 模式紧凑过滤条 */}
        {appMode === 'agent' && (
          <div className="flex flex-wrap items-center gap-2 sm:gap-x-3 sm:gap-y-1.5 px-3 py-2 sm:px-4 sm:py-1.5 border-b border-border/40 bg-muted/30 text-xs sm:text-[11px] text-muted-foreground">
            <select
              aria-label="筛选工作区"
              value={selectedWorkspaceId}
              onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              className="h-8 sm:h-6 w-full sm:w-auto sm:max-w-[160px] rounded border border-border bg-background px-2 sm:px-1.5 text-xs sm:text-[11px] text-foreground outline-none focus:border-primary/50"
            >
              <option value="">全部工作区</option>
              {agentWorkspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>

            <label className="inline-flex items-center gap-1 cursor-pointer select-none hover:text-foreground">
              <input
                type="checkbox"
                checked={hideAutomations}
                onChange={(e) => setHideAutomations(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>隐藏定时任务</span>
            </label>

            <label className="inline-flex items-center gap-1 cursor-pointer select-none hover:text-foreground">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => setIncludeArchived(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>含已归档</span>
            </label>

            <label className="inline-flex items-center gap-1 cursor-pointer select-none hover:text-foreground">
              <input
                type="checkbox"
                checked={rootOnly}
                onChange={(e) => setRootOnly(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>仅主会话</span>
            </label>

            {hasRebuildIndex && (
              <button
                type="button"
                disabled={rebuildingIndex}
                onClick={() => void handleRebuildIndex()}
                className={cn(
                  'ml-auto inline-flex items-center gap-1 px-2 py-1 sm:py-0.5 min-h-[28px] sm:min-h-0 rounded border border-border',
                  'bg-background text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors',
                  'disabled:opacity-50',
                )}
              >
                <RefreshCw size={10} className={cn(rebuildingIndex && 'animate-spin')} />
                <span>重建索引</span>
              </button>
            )}
          </div>
        )}

        {/* 搜索结果 */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div ref={listRef} className="h-full max-h-[calc(85dvh-11rem)] sm:h-auto sm:max-h-[400px] overflow-y-auto scrollbar-thin">
            {!hasSearched && (
              <div className="py-12 text-center text-[13px] text-foreground/40">
                {trimmedQuery.length === 0
                  ? appMode === 'agent' && hasFtsSearch
                    ? '输入至少 2 个字符即可自动检索'
                    : '输入关键词后按 Enter 或点击搜索'
                  : trimmedQuery.length < 2
                    ? '关键词至少需要 2 个字符'
                    : appMode === 'agent' && hasFtsSearch
                      ? '准备检索，或按 Enter 立即搜索'
                      : '按 Enter 或点击搜索开始查找'}
              </div>
            )}

            {hasSearched && loading && allResults.length === 0 && (
              <div className="py-12 flex items-center justify-center gap-2 text-[13px] text-foreground/40">
                <Loader2 size={14} className="animate-spin" />
                <span>正在搜索...</span>
              </div>
            )}

            {hasSearched && !loading && allResults.length === 0 && (
              <div className="py-8 flex flex-col items-center gap-3 text-[13px] text-foreground/40">
                <span>未找到匹配结果</span>
                <button
                  onClick={() => void handleAgentSearch()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium bg-blue-500/10 text-blue-500 hover:bg-blue-500/20 transition-colors"
                >
                  <Bot size={12} />
                  <span>试试 Agent 搜索</span>
                </button>
              </div>
            )}

            {/* 标题匹配区域 */}
            {titleResults.length > 0 && (
              <div className="py-1 animate-in fade-in duration-150">
                <div className="px-4 pt-2 pb-1 text-[11px] font-medium text-foreground/40 select-none">
                  标题匹配
                </div>
                {titleResults.map((result, idx) => (
                  <SearchResultRow
                    key={`title-${result.id}`}
                    result={result}
                    index={idx}
                    isSelected={selectedIndex === idx}
                    committedQuery={committedQuery}
                    miniMapDisabled={!sessionHoverPreviewEnabled}
                    getAgentWorkspaceName={getAgentWorkspaceName}
                    onSelect={navigateToResult}
                    onHover={setSelectedIndex}
                  />
                ))}
              </div>
            )}

            {/* 内容匹配区域 */}
            {(contentResults.length > 0 || (loading && hasSearched && titleResults.length > 0)) && (
              <div className="py-1 border-t border-border/30 animate-in fade-in duration-150">
                <div className="px-4 pt-2 pb-1 flex items-center gap-2 text-[11px] font-medium text-foreground/40 select-none">
                  <span>消息内容匹配</span>
                  {loading && <Loader2 size={12} className="animate-spin text-foreground/30" />}
                </div>
                {contentResults.map((result, i) => (
                  <SearchResultRow
                    key={`content-${result.id}-${result.messageId}`}
                    result={result}
                    index={titleResults.length + i}
                    isSelected={selectedIndex === titleResults.length + i}
                    committedQuery={committedQuery}
                    miniMapDisabled={!sessionHoverPreviewEnabled}
                    getAgentWorkspaceName={getAgentWorkspaceName}
                    onSelect={navigateToResult}
                    onHover={setSelectedIndex}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 底部快捷键提示 + FTS 索引耗时状态 */}
        <div
          className={cn(
            'items-center justify-between gap-3 px-3 sm:px-4 py-2 border-t border-border/30 text-[11px] text-foreground/35',
            indexStatusText ? 'flex' : 'hidden sm:flex',
          )}
        >
          <div className="hidden sm:flex items-center gap-3">
            <span className="flex items-center gap-1">
              <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">↵</kbd>
              <span>{isQueryDirty || !hasSearched ? '搜索' : '打开'}</span>
            </span>
            {allResults.length > 0 && (
              <span className="flex items-center gap-1">
                <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">↑↓</kbd>
                <span>选择</span>
              </span>
            )}
            <span className="flex items-center gap-1">
              <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">Esc</kbd>
              <span>关闭</span>
            </span>
          </div>

          {indexStatusText && (
            <span className="truncate text-[11px] text-muted-foreground tabular-nums">
              {indexStatusText}
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
