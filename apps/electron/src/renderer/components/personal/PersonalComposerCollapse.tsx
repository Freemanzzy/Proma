import * as React from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronUp, Square } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  COMPOSER_COLLAPSE_ANIMATION_MS,
  COMPOSER_COLLAPSE_MEDIA_QUERY,
  formatQueuedBadge,
  getComposerCollapseStore,
  isComposerCollapseEnabled,
  isScrolledToBottom,
  nextPinnedScrollTop,
  resolveComposerCollapsed,
  shouldAutoExpandOnGrowth,
  type ComposerGrowthSample,
} from '@/lib/personal-composer-collapse'

function subscribeMobileMedia(listener: () => void): () => void {
  const query = window.matchMedia?.(COMPOSER_COLLAPSE_MEDIA_QUERY)
  query?.addEventListener?.('change', listener)
  return () => query?.removeEventListener?.('change', listener)
}

const getEnabledSnapshot = (): boolean => isComposerCollapseEnabled(window as never)

/** 手机 Web Remote 视图才启用；状态来自每设备一份的 localStorage 开关。 */
export function usePersonalComposerCollapse(): { enabled: boolean; collapsed: boolean } {
  const enabled = React.useSyncExternalStore(subscribeMobileMedia, getEnabledSnapshot, () => false)
  const store = getComposerCollapseStore()
  const stored = React.useSyncExternalStore(store.subscribe, store.get, () => false)
  return { enabled, collapsed: resolveComposerCollapsed(enabled, stored) }
}

/** 附件/引用 chip 在同一会话内增加时自动展开（不聚焦、不弹键盘）。 */
export function usePersonalComposerExpandOnGrowth(sessionId: string, count: number): void {
  const previousRef = React.useRef<ComposerGrowthSample | null>(null)
  React.useEffect(() => {
    const next = { sessionId, count }
    const grew = shouldAutoExpandOnGrowth(previousRef.current, next)
    previousRef.current = next
    if (grew) getComposerCollapseStore().set(false)
  }, [sessionId, count])
}

/** 本输入区所在会话视图中的消息滚动容器（有消息时才能定位）。 */
function findMessagesScroller(from: HTMLElement | null): HTMLElement | null {
  const message = from?.closest('[data-input-mode]')?.parentElement?.querySelector<HTMLElement>('[data-message-id]')
  for (let node = message?.parentElement ?? null; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

interface PersonalComposerCollapseProps {
  enabled: boolean
  collapsed: boolean
  children: React.ReactNode
  streaming: boolean
  isStopping: boolean
  onStop: () => void
  hasUnsentContent: boolean
  queuedCount: number
  /** 收起时渲染在收起栏上方的排队消息条（保持可操作）。 */
  collapsedQueue?: React.ReactNode
  /** 点「输入消息…」展开后聚焦编辑器；在点击手势内同步调用，iOS 才会弹键盘。 */
  onFocusEditor: () => void
}

/**
 * 包裹现有输入框：手机视图下提供收起按钮与收起栏。
 * 收起只是隐藏（不卸载编辑器），草稿、chip、附件、模型/权限选择保持不变。
 */
export function PersonalComposerCollapse({
  enabled,
  collapsed,
  children,
  streaming,
  isStopping,
  onStop,
  hasUnsentContent,
  queuedCount,
  collapsedQueue,
  onFocusEditor,
}: PersonalComposerCollapseProps): React.ReactElement {
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const innerRef = React.useRef<HTMLDivElement>(null)
  const [animating, setAnimating] = React.useState(false)
  const previousCollapsedRef = React.useRef(collapsed)
  const pinToBottomRef = React.useRef(false)

  // 状态变更发生在 DOM 提交之前：此刻量得的「消息区是否在底部」才是切换前的真实状态。
  React.useEffect(() => getComposerCollapseStore().subscribe(() => {
    const scroller = findMessagesScroller(bodyRef.current)
    pinToBottomRef.current = scroller ? isScrolledToBottom(scroller) : false
  }), [])

  // 隐藏的可编辑区不得保持焦点：先 blur；inert 在提交时同步生效/解除，展开后同一手势内即可聚焦。
  // 不使用 visibility：其过渡会让展开后的首帧仍为 hidden，导致同一手势内 focus() 失败。
  React.useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const hidden = enabled && collapsed
    ;(body as HTMLElement & { inert?: boolean }).inert = hidden
    if (hidden) {
      const active = document.activeElement
      if (active instanceof HTMLElement && body.contains(active)) active.blur()
    }
  }, [enabled, collapsed])

  React.useEffect(() => {
    if (previousCollapsedRef.current === collapsed) return
    previousCollapsedRef.current = collapsed
    const pin = pinToBottomRef.current
    pinToBottomRef.current = false
    const animated = !prefersReducedMotion()
    if (animated) setAnimating(true)
    // 原本在底部则整个过渡期内逐帧贴底；结束时先退 2px 再回到底部，产生一次「向下」滚动，
    // 让 use-stick-to-bottom 解除因容器变高时 scrollTop 夹取而误判的「用户上滑」脱离状态。
    const started = performance.now()
    const duration = animated ? COMPOSER_COLLAPSE_ANIMATION_MS + 40 : 0
    let frame = 0
    const step = (): void => {
      const scroller = pin ? findMessagesScroller(bodyRef.current) : null
      const pinned = scroller ? nextPinnedScrollTop(scroller) : null
      if (scroller && pinned !== null) scroller.scrollTop = pinned
      if (performance.now() - started < duration) {
        frame = requestAnimationFrame(step)
        return
      }
      if (scroller) {
        const target = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        if (target >= 2) {
          scroller.scrollTop = target - 2
          frame = requestAnimationFrame(() => { scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight) })
        }
      }
    }
    frame = requestAnimationFrame(step)
    const timer = window.setTimeout(() => {
      setAnimating(false)
      if (innerRef.current) innerRef.current.scrollTop = 0
    }, COMPOSER_COLLAPSE_ANIMATION_MS + 20)
    return () => { window.clearTimeout(timer); cancelAnimationFrame(frame) }
  }, [collapsed])

  if (!enabled) return <>{children}</>

  const store = getComposerCollapseStore()
  const queuedBadge = formatQueuedBadge(queuedCount)
  const animation = prefersReducedMotion() ? 'none' : `grid-template-rows ${COMPOSER_COLLAPSE_ANIMATION_MS}ms ease-out`

  const collapse = (): void => {
    const body = bodyRef.current
    const active = document.activeElement
    if (body && active instanceof HTMLElement && body.contains(active)) active.blur()
    store.set(true)
  }
  const expand = (): void => { store.set(false) }
  const expandAndFocus = (): void => {
    // 同步提交展开（解除 inert）后立即聚焦，保持在用户手势内。
    flushSync(() => { store.set(false) })
    onFocusEditor()
  }

  return (
    <div data-personal-composer-collapse data-collapsed={collapsed ? 'true' : 'false'}>
      <div
        ref={bodyRef}
        data-personal-composer-body
        aria-hidden={collapsed || undefined}
        className="grid"
        style={{
          gridTemplateRows: collapsed ? '0fr' : '1fr',
          transition: animation,
        }}
      >
        <div
          ref={innerRef}
          className={cn('min-h-0', (collapsed || animating) && 'overflow-hidden')}
        >
          <div className="relative flex h-4 items-center justify-center">
            <button
              type="button"
              data-personal-composer-collapse-button
              aria-label="收起输入框"
              onClick={collapse}
              className="absolute left-1/2 top-1/2 flex h-11 min-w-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center text-muted-foreground/70 active:text-foreground"
            >
              <span className="flex h-4 w-9 items-center justify-center rounded-full border-[0.5px] border-border bg-background/80">
                <ChevronDown className="size-3.5" aria-hidden />
              </span>
            </button>
          </div>
          {children}
        </div>
      </div>
      {collapsed && queuedCount > 0 && collapsedQueue && (
        <div
          data-personal-composer-queue
          className="mb-1.5 max-h-[34vh] overflow-y-auto rounded-[17px] border-[0.5px] border-border bg-background/70 backdrop-blur-sm [&>div]:border-b-0"
        >
          {collapsedQueue}
        </div>
      )}
      {collapsed && (
        <div
          data-personal-composer-bar
          className="flex h-11 items-center gap-0.5 rounded-[17px] border-[0.5px] border-border bg-background/70 pr-1 backdrop-blur-sm"
        >
          <button
            type="button"
            data-personal-composer-expand
            aria-label="展开输入框"
            onClick={expand}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[17px] text-muted-foreground active:text-foreground"
          >
            <ChevronUp className="size-[18px]" aria-hidden />
          </button>
          <button
            type="button"
            data-personal-composer-open
            onClick={expandAndFocus}
            className="flex h-11 min-w-0 flex-1 items-center gap-2 text-left text-sm text-muted-foreground"
          >
            <span className="truncate">输入消息…</span>
            {hasUnsentContent && (
              <span
                role="img"
                data-personal-composer-unsent
                aria-label="有未发送内容"
                className="size-2 shrink-0 rounded-full bg-primary"
              />
            )}
          </button>
          {queuedBadge && (
            <span
              role="img"
              data-personal-composer-queued
              aria-label={`${queuedBadge} 条排队消息`}
              className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground"
            >
              排队 {queuedBadge}
            </span>
          )}
          {streaming && (
            <button
              type="button"
              data-personal-composer-stop
              aria-label={isStopping ? '再次停止 Agent' : '停止 Agent'}
              onClick={onStop}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[17px] text-destructive active:bg-destructive/10"
            >
              <Square className="size-4" fill="currentColor" strokeWidth={0} aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
