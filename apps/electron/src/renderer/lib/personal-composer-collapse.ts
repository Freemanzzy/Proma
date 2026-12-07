/**
 * 手机端（Web Remote）输入框收起/展开：纯逻辑与本机状态存储。
 *
 * 状态每台设备一个全局开关，只存 localStorage：不写 settings（手机端 settings:update 为 denied）。
 * 视图组件见 components/personal/PersonalComposerCollapse.tsx；本文件不依赖 React。
 */

export const COMPOSER_COLLAPSE_STORAGE_KEY = 'proma-personal-composer-collapsed'
/** 与 AgentView 里 isMobileWebRemote 使用同一个宽度判断。 */
export const COMPOSER_COLLAPSE_MEDIA_QUERY = '(max-width: 767px)'
/** 收起/展开动画时长上限（ms）。 */
export const COMPOSER_COLLAPSE_ANIMATION_MS = 150

type FlagStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** 只有精确的 '1' 视为收起；缺失、损坏或未知值一律按展开处理（不丢输入框）。 */
export function parseCollapsedFlag(raw: string | null | undefined): boolean {
  return raw === '1'
}

export function readCollapsedFlag(storage: FlagStorage | null | undefined): boolean {
  if (!storage) return false
  try {
    return parseCollapsedFlag(storage.getItem(COMPOSER_COLLAPSE_STORAGE_KEY))
  } catch {
    return false
  }
}

/** 与 readCollapsedFlag 相同，但读取失败（无存储或抛错）时返回 undefined，便于调用方区分“读不到”和“有效的展开值”。 */
export function tryReadCollapsedFlag(storage: FlagStorage | null | undefined): boolean | undefined {
  if (!storage) return undefined
  try {
    return parseCollapsedFlag(storage.getItem(COMPOSER_COLLAPSE_STORAGE_KEY))
  } catch {
    return undefined
  }
}

/** 返回是否写入成功；隐私模式等写入失败时仅保留内存状态。 */
export function writeCollapsedFlag(storage: FlagStorage | null | undefined, collapsed: boolean): boolean {
  if (!storage) return false
  try {
    if (collapsed) storage.setItem(COMPOSER_COLLAPSE_STORAGE_KEY, '1')
    else storage.removeItem(COMPOSER_COLLAPSE_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

interface WebRemoteWindowLike {
  __PROMA_WEB_REMOTE__?: boolean
  matchMedia?: (query: string) => { matches: boolean }
}

/** 仅 Web Remote 手机视图启用；桌面和 Web Remote 大视口永不收起。 */
export function isComposerCollapseEnabled(win: WebRemoteWindowLike | undefined): boolean {
  if (!win || win.__PROMA_WEB_REMOTE__ !== true) return false
  return win.matchMedia?.(COMPOSER_COLLAPSE_MEDIA_QUERY).matches ?? false
}

/** 生效的收起状态：未启用（桌面/大视口）时始终展开，存储值保留以便回到手机视图后恢复。 */
export function resolveComposerCollapsed(enabled: boolean, stored: boolean): boolean {
  return enabled && stored
}

export interface ComposerGrowthSample {
  sessionId: string
  count: number
}

/**
 * 附件、引用 chip 数量在**同一会话内增加**时自动展开。
 * 首次采样、切换会话、数量不变或减少（用户自己删除、发送后清空）都不展开。
 */
export function shouldAutoExpandOnGrowth(previous: ComposerGrowthSample | null, next: ComposerGrowthSample): boolean {
  if (!previous || previous.sessionId !== next.sessionId) return false
  return next.count > previous.count
}

/** 收起栏的「有未发送内容」圆点：草稿文本、引用 chip、附件任一非空。 */
export function hasUnsentComposerContent(input: {
  hasText: boolean
  attachmentCount: number
  hasQuote: boolean
}): boolean {
  return input.hasText || input.attachmentCount > 0 || input.hasQuote
}

/** 排队消息数量徽标文字：0 不显示，超过 99 显示 99+。 */
export function formatQueuedBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null
  const whole = Math.floor(count)
  return whole > 99 ? '99+' : String(whole)
}

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

/** 消息区是否在底部（容差 4px，兼容亚像素）。 */
export function isScrolledToBottom(metrics: ScrollMetrics, tolerance = 4): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= tolerance
}

/**
 * 输入框收起/展开会改变消息区容器高度，use-stick-to-bottom 只观察内容高度，不会重新贴底，
 * 且浏览器在容器变高时的 scrollTop 夹取会被它当成「用户上滑」而脱离锁定。
 * 返回此帧应写入的 scrollTop：未到底部则返回目标值；已到底部返回 null（无需写入）。
 */
export function nextPinnedScrollTop(metrics: ScrollMetrics): number | null {
  const target = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  return metrics.scrollTop < target - 0.5 ? target : null
}

export interface ComposerCollapseStore {
  get: () => boolean
  set: (collapsed: boolean) => void
  subscribe: (listener: () => void) => () => void
}

/**
 * 内存缓存 + localStorage 持久化。`storage` 事件（同一设备其他标签页）会同步进来。
 * 写入失败时内存值仍然生效，本次页面生命周期内行为一致。
 */
export function createComposerCollapseStore(
  storage: FlagStorage | null | undefined,
  onStorageEvent?: (handler: (event: { key: string | null }) => void) => () => void,
): ComposerCollapseStore {
  let value = readCollapsedFlag(storage)
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const listener of [...listeners]) listener() }
  let detach: (() => void) | null = null
  // 最近一次写入失败时，内存值是本页面生命周期内唯一可信的状态，补读不得用旧存储值覆盖它。
  let memoryOnly = false
  const syncFromStorage = (reason: 'event' | 'reattach'): void => {
    if (reason === 'reattach' && memoryOnly) return
    const next = tryReadCollapsedFlag(storage)
    if (next === undefined) return
    // 收到其他标签页的 storage 事件说明存储可用且已有新值，此后恢复以存储为准。
    if (reason === 'event') memoryOnly = false
    if (next === value) return
    value = next
    emit()
  }
  const attach = (): void => {
    if (detach || !onStorageEvent) return
    detach = onStorageEvent((event) => {
      if (event.key !== null && event.key !== COMPOSER_COLLAPSE_STORAGE_KEY) return
      syncFromStorage('event')
    })
    // 所有订阅者卸载期间（如切到 Vault/规划页）监听已摘除，其他标签页的修改不会送达；
    // 恢复监听时补读一次持久化值，避免单例值陈旧。
    syncFromStorage('reattach')
  }
  return {
    get: () => value,
    set: (collapsed) => {
      if (collapsed === value) return
      value = collapsed
      memoryOnly = !writeCollapsedFlag(storage, collapsed)
      emit()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      attach()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && detach) {
          detach()
          detach = null
        }
      }
    },
  }
}

let sharedStore: ComposerCollapseStore | null = null

export function getComposerCollapseStore(): ComposerCollapseStore {
  if (sharedStore) return sharedStore
  let storage: Storage | null = null
  try {
    storage = typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    storage = null
  }
  sharedStore = createComposerCollapseStore(storage, (handler) => {
    if (typeof window === 'undefined') return () => {}
    const listener = (event: StorageEvent): void => handler({ key: event.key })
    window.addEventListener('storage', listener)
    return () => window.removeEventListener('storage', listener)
  })
  return sharedStore
}

/**
 * 外部入口（引用 chip、文件/会话引用、重新编辑、附件）向输入框写入内容时调用：
 * 手机视图下展开输入框，但不聚焦、不弹键盘。非手机视图与已展开时为空操作。
 */
export function requestComposerExpand(): void {
  if (typeof window === 'undefined') return
  if (!isComposerCollapseEnabled(window as unknown as WebRemoteWindowLike)) return
  getComposerCollapseStore().set(false)
}
