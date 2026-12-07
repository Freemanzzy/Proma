import { describe, expect, test } from 'bun:test'
import {
  COMPOSER_COLLAPSE_STORAGE_KEY,
  createComposerCollapseStore,
  formatQueuedBadge,
  hasUnsentComposerContent,
  isComposerCollapseEnabled,
  isScrolledToBottom,
  nextPinnedScrollTop,
  parseCollapsedFlag,
  readCollapsedFlag,
  resolveComposerCollapsed,
  shouldAutoExpandOnGrowth,
  writeCollapsedFlag,
} from './personal-composer-collapse'

function memoryStorage(initial: Record<string, string> = {}): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial))
  return {
    data,
    get length() { return data.size },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => { data.delete(key) },
    setItem: (key: string, value: string) => { data.set(key, value) },
  }
}

const throwingStorage = {
  getItem: () => { throw new Error('denied') },
  setItem: () => { throw new Error('quota') },
  removeItem: () => { throw new Error('denied') },
}

describe('collapsed flag storage', () => {
  test('only the exact value 1 means collapsed; anything else expands', () => {
    expect(parseCollapsedFlag('1')).toBe(true)
    for (const raw of [null, undefined, '', '0', 'true', 'false', ' 1', '11', 'collapsed']) {
      expect(parseCollapsedFlag(raw as string | null | undefined)).toBe(false)
    }
  })

  test('read/write round-trips and removes the key when expanded', () => {
    const storage = memoryStorage()
    expect(readCollapsedFlag(storage)).toBe(false)
    expect(writeCollapsedFlag(storage, true)).toBe(true)
    expect(storage.data.get(COMPOSER_COLLAPSE_STORAGE_KEY)).toBe('1')
    expect(readCollapsedFlag(storage)).toBe(true)
    expect(writeCollapsedFlag(storage, false)).toBe(true)
    expect(storage.data.has(COMPOSER_COLLAPSE_STORAGE_KEY)).toBe(false)
    expect(readCollapsedFlag(storage)).toBe(false)
  })

  test('missing or throwing storage fails open (expanded) and reports write failure', () => {
    expect(readCollapsedFlag(null)).toBe(false)
    expect(readCollapsedFlag(throwingStorage)).toBe(false)
    expect(writeCollapsedFlag(null, true)).toBe(false)
    expect(writeCollapsedFlag(throwingStorage, true)).toBe(false)
  })
})

describe('enablement', () => {
  const media = (matches: boolean) => (query: string) => ({ matches: query === '(max-width: 767px)' ? matches : false })
  test('only Web Remote with a narrow viewport enables collapse', () => {
    expect(isComposerCollapseEnabled({ __PROMA_WEB_REMOTE__: true, matchMedia: media(true) })).toBe(true)
    expect(isComposerCollapseEnabled({ __PROMA_WEB_REMOTE__: true, matchMedia: media(false) })).toBe(false)
    expect(isComposerCollapseEnabled({ matchMedia: media(true) })).toBe(false)
    expect(isComposerCollapseEnabled({ __PROMA_WEB_REMOTE__: false, matchMedia: media(true) })).toBe(false)
    expect(isComposerCollapseEnabled({ __PROMA_WEB_REMOTE__: true })).toBe(false)
    expect(isComposerCollapseEnabled(undefined)).toBe(false)
  })

  test('a stored collapsed flag never collapses the desktop composer', () => {
    expect(resolveComposerCollapsed(false, true)).toBe(false)
    expect(resolveComposerCollapsed(true, true)).toBe(true)
    expect(resolveComposerCollapsed(true, false)).toBe(false)
  })
})

describe('auto-expand on growth', () => {
  test('attachment/quote count increase within the same session expands', () => {
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 0 }, { sessionId: 'a', count: 1 })).toBe(true)
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 2 }, { sessionId: 'a', count: 3 })).toBe(true)
  })

  test('first sample, session switch, unchanged, decrease and clear never expand', () => {
    expect(shouldAutoExpandOnGrowth(null, { sessionId: 'a', count: 3 })).toBe(false)
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 0 }, { sessionId: 'b', count: 4 })).toBe(false)
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 2 }, { sessionId: 'a', count: 2 })).toBe(false)
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 2 }, { sessionId: 'a', count: 1 })).toBe(false)
    expect(shouldAutoExpandOnGrowth({ sessionId: 'a', count: 2 }, { sessionId: 'a', count: 0 })).toBe(false)
  })
})

describe('unsent content indicator', () => {
  test('any of draft text, attachments or quote chip shows the dot', () => {
    expect(hasUnsentComposerContent({ hasText: false, attachmentCount: 0, hasQuote: false })).toBe(false)
    expect(hasUnsentComposerContent({ hasText: true, attachmentCount: 0, hasQuote: false })).toBe(true)
    expect(hasUnsentComposerContent({ hasText: false, attachmentCount: 1, hasQuote: false })).toBe(true)
    expect(hasUnsentComposerContent({ hasText: false, attachmentCount: 0, hasQuote: true })).toBe(true)
  })

  test('queued badge hides at zero and caps at 99+', () => {
    expect(formatQueuedBadge(0)).toBeNull()
    expect(formatQueuedBadge(-1)).toBeNull()
    expect(formatQueuedBadge(Number.NaN)).toBeNull()
    expect(formatQueuedBadge(1)).toBe('1')
    expect(formatQueuedBadge(99)).toBe('99')
    expect(formatQueuedBadge(100)).toBe('99+')
  })
})

describe('collapse store', () => {
  test('restores persisted state, persists changes and notifies once per change', () => {
    const storage = memoryStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: '1' })
    const store = createComposerCollapseStore(storage)
    expect(store.get()).toBe(true)
    let notified = 0
    const off = store.subscribe(() => { notified += 1 })
    store.set(true)
    expect(notified).toBe(0)
    store.set(false)
    expect(notified).toBe(1)
    expect(storage.data.has(COMPOSER_COLLAPSE_STORAGE_KEY)).toBe(false)
    store.set(true)
    expect(notified).toBe(2)
    expect(storage.data.get(COMPOSER_COLLAPSE_STORAGE_KEY)).toBe('1')
    off()
    store.set(false)
    expect(notified).toBe(2)
  })

  test('storage failure keeps in-memory state for this page lifetime', () => {
    const store = createComposerCollapseStore(throwingStorage)
    expect(store.get()).toBe(false)
    store.set(true)
    expect(store.get()).toBe(true)
  })

  test('cross-tab storage events sync only for the composer key, detach after last unsubscribe', () => {
    const storage = memoryStorage()
    let handler: ((event: { key: string | null }) => void) | null = null
    let detached = 0
    const store = createComposerCollapseStore(storage, (next) => {
      handler = next
      return () => { handler = null; detached += 1 }
    })
    let notified = 0
    const off = store.subscribe(() => { notified += 1 })
    storage.setItem(COMPOSER_COLLAPSE_STORAGE_KEY, '1')
    handler!({ key: 'other-key' })
    expect(store.get()).toBe(false)
    handler!({ key: COMPOSER_COLLAPSE_STORAGE_KEY })
    expect(store.get()).toBe(true)
    expect(notified).toBe(1)
    handler!({ key: COMPOSER_COLLAPSE_STORAGE_KEY })
    expect(notified).toBe(1)
    storage.removeItem(COMPOSER_COLLAPSE_STORAGE_KEY)
    handler!({ key: null })
    expect(store.get()).toBe(false)
    expect(notified).toBe(2)
    off()
    expect(detached).toBe(1)
    expect(handler).toBeNull()
  })
})

describe('collapse store resubscribe', () => {
  test('a change made while no subscriber was attached is picked up and notified on resubscribe', () => {
    const storage = memoryStorage()
    let attached = 0
    const store = createComposerCollapseStore(storage, () => { attached += 1; return () => { attached -= 1 } })
    const first = store.subscribe(() => {})
    expect(attached).toBe(1)
    first()
    expect(attached).toBe(0)
    // another tab collapses while every subscriber is unmounted (e.g. Vault/planning page)
    storage.setItem(COMPOSER_COLLAPSE_STORAGE_KEY, '1')
    expect(store.get()).toBe(false)
    const seen: boolean[] = []
    const second = store.subscribe(() => { seen.push(store.get()) })
    expect(store.get()).toBe(true)
    expect(seen).toEqual([true])
    // and back: expanded elsewhere during another gap
    second()
    storage.removeItem(COMPOSER_COLLAPSE_STORAGE_KEY)
    const third = store.subscribe(() => { seen.push(store.get()) })
    expect(store.get()).toBe(false)
    expect(seen).toEqual([true, false])
    third()
  })

  test('resubscribing without any external change does not notify', () => {
    const storage = memoryStorage({ [COMPOSER_COLLAPSE_STORAGE_KEY]: '1' })
    const store = createComposerCollapseStore(storage, () => () => {})
    let notified = 0
    store.subscribe(() => { notified += 1 })()
    store.subscribe(() => { notified += 1 })
    expect(store.get()).toBe(true)
    expect(notified).toBe(0)
  })
})

describe('keeping the message list pinned to the bottom', () => {
  test('bottom detection tolerates 4px sub-pixel error', () => {
    expect(isScrolledToBottom({ scrollHeight: 604, scrollTop: 18, clientHeight: 586 })).toBe(true)
    expect(isScrolledToBottom({ scrollHeight: 604, scrollTop: 14, clientHeight: 586 })).toBe(true)
    expect(isScrolledToBottom({ scrollHeight: 604, scrollTop: 13, clientHeight: 586 })).toBe(false)
    expect(isScrolledToBottom({ scrollHeight: 500, scrollTop: 0, clientHeight: 757 })).toBe(true)
  })

  test('pinned scrollTop is the new maximum, or null when already there', () => {
    // container shrank (composer expanded) while content stayed the same
    expect(nextPinnedScrollTop({ scrollHeight: 604, scrollTop: 0, clientHeight: 586 })).toBe(18)
    expect(nextPinnedScrollTop({ scrollHeight: 2160, scrollTop: 1403, clientHeight: 586 })).toBe(1574)
    expect(nextPinnedScrollTop({ scrollHeight: 604, scrollTop: 18, clientHeight: 586 })).toBeNull()
    expect(nextPinnedScrollTop({ scrollHeight: 604, scrollTop: 17.7, clientHeight: 586 })).toBeNull()
    // content fits: nothing to scroll
    expect(nextPinnedScrollTop({ scrollHeight: 500, scrollTop: 0, clientHeight: 757 })).toBeNull()
  })

})

describe('collapse store persistence failure', () => {
  test('a failed write keeps the in-memory state across resubscribe (no stale storage overwrite)', () => {
    // readable storage whose writes fail (quota / private mode)
    const storage = memoryStorage()
    storage.setItem = () => { throw new Error('quota') }
    storage.removeItem = () => { throw new Error('quota') }
    const store = createComposerCollapseStore(storage, () => () => {})
    store.subscribe(() => {})()
    store.set(true)
    expect(store.get()).toBe(true)
    const seen: boolean[] = []
    store.subscribe(() => { seen.push(store.get()) })
    expect(store.get()).toBe(true)
    expect(seen).toEqual([])
  })

  test('unreadable or missing storage never collapses the in-memory value on resubscribe', () => {
    for (const storage of [throwingStorage, null]) {
      const store = createComposerCollapseStore(storage as never, () => () => {})
      store.set(true)
      store.subscribe(() => {})()
      store.subscribe(() => {})
      expect(store.get()).toBe(true)
    }
  })

  test('a cross-tab storage event after a failed write resumes storage as the source of truth', () => {
    const storage = memoryStorage()
    const realSet = storage.setItem.bind(storage)
    storage.setItem = () => { throw new Error('quota') }
    let handler: ((event: { key: string | null }) => void) | null = null
    const store = createComposerCollapseStore(storage, (next) => { handler = next; return () => { handler = null } })
    const off = store.subscribe(() => {})
    store.set(true)
    expect(store.get()).toBe(true)
    // another tab successfully writes "expanded" (key absent) and fires an event
    handler!({ key: COMPOSER_COLLAPSE_STORAGE_KEY })
    expect(store.get()).toBe(false)
    off()
    realSet(COMPOSER_COLLAPSE_STORAGE_KEY, '1')
    store.subscribe(() => {})
    expect(store.get()).toBe(true)
  })
})
