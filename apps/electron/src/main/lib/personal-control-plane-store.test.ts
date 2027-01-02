import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_DISMISSED_REVIEW_KEYS,
  MAX_PINNED_SESSIONS,
  createPersonalControlPlaneStore,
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
})
