import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_DISMISSED_REVIEW_KEYS,
  MAX_LINKED_NODES,
  MAX_LINKED_SESSIONS_PER_NODE,
  MAX_PINNED_SESSIONS,
  createPersonalControlPlaneStore,
  validateNodeKey,
} from './personal-control-plane-store'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-cp-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('personal-control-plane-store', () => {
  test('returns empty state when file does not exist and persists dismiss/restore/pin with 0600 mode', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'personal-control-plane.json')
    let tick = 1000
    const store = createPersonalControlPlaneStore(filePath, { now: () => ++tick })

    expect(store.getState()).toEqual({
      version: 1,
      dismissedReviewKeys: {},
      pinnedSessionIds: [],
    })

    store.updateState({ action: 'dismiss-review', key: 'review-a' })
    store.updateState({ action: 'dismiss-review', key: 'review-b' })
    store.updateState({ action: 'toggle-pin-session', key: 'sess-1' })
    store.updateState({ action: 'toggle-pin-session', key: 'sess-2' })

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }

    // 新实例从磁盘读取确认持久化
    const reloaded = createPersonalControlPlaneStore(filePath)
    expect(reloaded.getState()).toEqual({
      version: 1,
      dismissedReviewKeys: { 'review-a': 1001, 'review-b': 1002 },
      pinnedSessionIds: ['sess-2', 'sess-1'],
    })

    // 取消 pin 与恢复已阅
    reloaded.updateState({ action: 'restore-review', key: 'review-a' })
    reloaded.updateState({ action: 'toggle-pin-session', key: 'sess-1' })

    const finalState = createPersonalControlPlaneStore(filePath).getState()
    expect(finalState.dismissedReviewKeys).toEqual({ 'review-b': 1002 })
    expect(finalState.pinnedSessionIds).toEqual(['sess-2'])
  })

  test('validates keys strictly', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    const store = createPersonalControlPlaneStore(filePath)

    expect(() => store.updateState({ action: 'dismiss-review', key: '' })).toThrow()
    expect(() => store.updateState({ action: 'dismiss-review', key: '   ' })).toThrow()
    expect(() => store.updateState({ action: 'dismiss-review', key: 'a'.repeat(201) })).toThrow()
    expect(() => store.updateState({ action: 'dismiss-review', key: 'bad\nkey' })).toThrow()
    expect(() => store.updateState({ action: 'dismiss-review', key: 'bad\x00key' })).toThrow()
    expect(() => store.updateState({ action: 'toggle-pin-session', key: '__proto__' })).toThrow()
    expect(() => store.updateState({ action: 'toggle-pin-session', key: 'constructor' })).toThrow()
  })

  test('enforces pinnedSessionIds max 12 and dismissedReviewKeys max 500 pruned by oldest timestamp', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    let clock = 10_000
    const store = createPersonalControlPlaneStore(filePath, { now: () => clock++ })

    for (let i = 1; i <= MAX_PINNED_SESSIONS + 5; i++) {
      store.updateState({ action: 'toggle-pin-session', key: `sess-${i}` })
    }
    const afterPin = store.getState()
    expect(afterPin.pinnedSessionIds.length).toBe(MAX_PINNED_SESSIONS)
    expect(afterPin.pinnedSessionIds[0]).toBe(`sess-${MAX_PINNED_SESSIONS + 5}`)
    expect(afterPin.pinnedSessionIds).not.toContain('sess-1')

    for (let i = 1; i <= MAX_DISMISSED_REVIEW_KEYS + 10; i++) {
      store.updateState({ action: 'dismiss-review', key: `rev-${i}` })
    }
    const afterDismiss = store.getState()
    const keys = Object.keys(afterDismiss.dismissedReviewKeys)
    expect(keys.length).toBe(MAX_DISMISSED_REVIEW_KEYS)
    expect(afterDismiss.dismissedReviewKeys['rev-1']).toBeUndefined()
    expect(afterDismiss.dismissedReviewKeys['rev-10']).toBeUndefined()
    expect(afterDismiss.dismissedReviewKeys['rev-11']).toBeDefined()
    expect(afterDismiss.dismissedReviewKeys[`rev-${MAX_DISMISSED_REVIEW_KEYS + 10}`]).toBeDefined()
  })

  test('warns, returns read-only empty state, and refuses to overwrite corrupted file', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    writeFileSync(filePath, '{corrupted json', 'utf-8')
    const warnings: string[] = []
    const store = createPersonalControlPlaneStore(filePath, { log: (m) => warnings.push(m) })

    expect(store.getState()).toEqual({
      version: 1,
      dismissedReviewKeys: {},
      pinnedSessionIds: [],
    })
    expect(warnings.some((w) => w.includes('WARN'))).toBe(true)
    expect(() => store.updateState({ action: 'dismiss-review', key: 'k1' })).toThrow(/损坏/)
    expect(readFileSync(filePath, 'utf-8')).toBe('{corrupted json')
  })

  test('remains compatible with legacy v1 files without linkedNodeSessions', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    const legacy = {
      version: 1 as const,
      dismissedReviewKeys: { 'review-legacy': 123 },
      pinnedSessionIds: ['sess-legacy'],
    }
    writeFileSync(filePath, JSON.stringify(legacy), 'utf-8')
    const store = createPersonalControlPlaneStore(filePath)
    expect(store.getState()).toEqual(legacy)
    expect('linkedNodeSessions' in store.getState()).toBe(false)
  })

  test('supports link-node-session dedup, recency order, 20-session cap, 200-node cap, and unlink cleanup', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    const store = createPersonalControlPlaneStore(filePath)
    const nodeA = 'rockmount::node-a'

    store.updateState({ action: 'link-node-session', nodeKey: nodeA, sessionId: 's-1' })
    store.updateState({ action: 'link-node-session', nodeKey: nodeA, sessionId: 's-2' })
    store.updateState({ action: 'link-node-session', nodeKey: nodeA, sessionId: 's-1' })
    expect(store.getState().linkedNodeSessions).toEqual({
      [nodeA]: ['s-1', 's-2'],
    })

    for (let i = 1; i <= MAX_LINKED_SESSIONS_PER_NODE + 5; i++) {
      store.updateState({ action: 'link-node-session', nodeKey: nodeA, sessionId: `cap-${i}` })
    }
    const capped = store.getState().linkedNodeSessions?.[nodeA] ?? []
    expect(capped).toHaveLength(MAX_LINKED_SESSIONS_PER_NODE)
    expect(capped[0]).toBe(`cap-${MAX_LINKED_SESSIONS_PER_NODE + 5}`)
    expect(capped).not.toContain('s-1')
    expect(capped).not.toContain('cap-5')

    // 重载验证持久化且移除后空键/空对象被清理
    const reloaded = createPersonalControlPlaneStore(filePath)
    expect(reloaded.getState().linkedNodeSessions?.[nodeA]).toEqual(capped)
    for (const id of capped) {
      reloaded.updateState({ action: 'unlink-node-session', nodeKey: nodeA, sessionId: id })
    }
    const cleared = reloaded.getState()
    expect(cleared.linkedNodeSessions).toBeUndefined()
    const onDisk = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>
    expect('linkedNodeSessions' in onDisk).toBe(false)

    // 多个节点时 unlink 只删除变空的节点，保留其余节点
    reloaded.updateState({ action: 'link-node-session', nodeKey: 'ws::n1', sessionId: 's-1' })
    reloaded.updateState({ action: 'link-node-session', nodeKey: 'ws::n2', sessionId: 's-2' })
    reloaded.updateState({ action: 'unlink-node-session', nodeKey: 'ws::n1', sessionId: 's-1' })
    expect(reloaded.getState().linkedNodeSessions).toEqual({ 'ws::n2': ['s-2'] })

    // 节点总数上限 200，保留最近更新的 200 个
    const nodeCapFile = join(makeTempDir(), 'node-cap.json')
    const nodeCapStore = createPersonalControlPlaneStore(nodeCapFile)
    for (let i = 1; i <= MAX_LINKED_NODES + 5; i++) {
      nodeCapStore.updateState({ action: 'link-node-session', nodeKey: `ws::node-${i}`, sessionId: `s-${i}` })
    }
    const linked = nodeCapStore.getState().linkedNodeSessions ?? {}
    expect(Object.keys(linked)).toHaveLength(MAX_LINKED_NODES)
    expect(linked['ws::node-1']).toBeUndefined()
    expect(linked['ws::node-5']).toBeUndefined()
    expect(linked['ws::node-6']).toEqual(['s-6'])
    expect(linked[`ws::node-${MAX_LINKED_NODES + 5}`]).toEqual([`s-${MAX_LINKED_NODES + 5}`])
  })

  test('validates nodeKey strictly and skips empty persisted arrays', () => {
    const filePath = join(makeTempDir(), 'personal-control-plane.json')
    const store = createPersonalControlPlaneStore(filePath)

    expect(validateNodeKey('rockmount::node-1')).toBe('rockmount::node-1')
    const invalidNodeKeys: unknown[] = [
      '',
      '   ',
      'no-separator',
      'a::b::c',
      '::node-1',
      'ws::',
      '  ::node-1',
      'ws::  ',
      '__proto__::node-1',
      'ws::constructor',
      'ws::prototype',
      'ws::bad\nnode',
      'ws::bad\x00node',
      `${'a'.repeat(100)}::${'b'.repeat(100)}`,
      123,
      null,
    ]
    for (const bad of invalidNodeKeys) {
      expect(() => validateNodeKey(bad)).toThrow()
      expect(() => store.updateState({
        action: 'link-node-session',
        nodeKey: bad as string,
        sessionId: 's-1',
      })).toThrow()
      expect(() => store.updateState({
        action: 'unlink-node-session',
        nodeKey: bad as string,
        sessionId: 's-1',
      })).toThrow()
    }

    // 持久化文件中包含空数组与重复项：空数组不保留，重复项去重截断
    const normalizedPath = join(makeTempDir(), 'normalized.json')
    writeFileSync(normalizedPath, JSON.stringify({
      version: 1,
      dismissedReviewKeys: {},
      pinnedSessionIds: [],
      linkedNodeSessions: {
        'ws::empty': [],
        'ws::dup': ['s-1', 's-2', 's-1', ...Array.from({ length: 25 }, (_, i) => `x-${i}`)],
      },
    }), 'utf-8')
    const normalized = createPersonalControlPlaneStore(normalizedPath).getState()
    expect(normalized.linkedNodeSessions?.['ws::empty']).toBeUndefined()
    expect(normalized.linkedNodeSessions?.['ws::dup']).toHaveLength(MAX_LINKED_SESSIONS_PER_NODE)
    expect(normalized.linkedNodeSessions?.['ws::dup']?.slice(0, 3)).toEqual(['s-1', 's-2', 'x-0'])

    // 非法 linkedNodeSessions 视为损坏文件，拒绝覆盖
    const corruptPath = join(makeTempDir(), 'corrupt-linked.json')
    const raw = JSON.stringify({
      version: 1,
      dismissedReviewKeys: {},
      pinnedSessionIds: [],
      linkedNodeSessions: { 'bad-no-sep': ['s-1'] },
    })
    writeFileSync(corruptPath, raw, 'utf-8')
    const warnings: string[] = []
    const corruptStore = createPersonalControlPlaneStore(corruptPath, { log: (m) => warnings.push(m) })
    expect(corruptStore.getState()).toEqual({ version: 1, dismissedReviewKeys: {}, pinnedSessionIds: [] })
    expect(warnings.some((w) => w.includes('WARN'))).toBe(true)
    expect(() => corruptStore.updateState({ action: 'link-node-session', nodeKey: 'ws::n1', sessionId: 's-1' })).toThrow(/损坏/)
    expect(readFileSync(corruptPath, 'utf-8')).toBe(raw)
  })
})
