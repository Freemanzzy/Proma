import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cloneOrCopyFileAtomic,
  resetPersonalSafeFileStateForTests,
  shouldRefreshBackup,
  writePersonalJsonFileAtomic,
} from './personal-safe-file-write'
import { createPersonalCoalescedWriter } from './personal-session-index-writer'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-safe-file-write-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetPersonalSafeFileStateForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('personal-safe-file-write', () => {
  test('cloneOrCopyFileAtomic creates an isolated backup file and leaves no temp file', () => {
    const dir = makeTempDir()
    const src = join(dir, 'index.json')
    const bak = join(dir, 'index.json.bak')
    writeFileSync(src, JSON.stringify({ version: 2, marker: 'v1' }), 'utf-8')

    cloneOrCopyFileAtomic(src, bak)
    // Subsequent overwrite of source must not mutate the CoW-cloned backup.
    writeFileSync(src, JSON.stringify({ version: 2, marker: 'v2' }), 'utf-8')

    expect(JSON.parse(readFileSync(bak, 'utf-8'))).toEqual({ version: 2, marker: 'v1' })
    expect(statSync(src).ino).not.toBe(statSync(bak).ino)
  })

  test('cloneOrCopyFileAtomic uses unpredictable exclusive temp names and ignores predictable symlink traps', () => {
    const { readdirSync, symlinkSync } = require('node:fs') as typeof import('node:fs')
    const dir = makeTempDir()
    const src = join(dir, 'index.json')
    const bak = join(dir, 'index.json.bak')
    const decoy = join(dir, 'decoy.txt')
    writeFileSync(src, JSON.stringify({ ok: true }), 'utf-8')
    writeFileSync(decoy, 'untouched', 'utf-8')
    symlinkSync(decoy, `${bak}.tmp.${process.pid}`)

    cloneOrCopyFileAtomic(src, bak)

    expect(readFileSync(decoy, 'utf-8')).toBe('untouched')
    expect(JSON.parse(readFileSync(bak, 'utf-8'))).toEqual({ ok: true })
    expect(readdirSync(dir).filter((name) => name.includes('.proma-'))).toEqual([])
  })

  test('writeJsonFileAtomic supports compact serialization while remaining compatible with readJsonFileSafe', () => {
    const dir = makeTempDir()
    const target = join(dir, 'agent-sessions.json')
    const payload = { version: 2, sessions: [{ id: 's1', title: 'Test', piEntryBindings: { a: '1', b: '2' } }] }

    writeJsonFileAtomic(target, payload, false, { compact: true })
    const raw = readFileSync(target, 'utf-8')
    expect(raw.includes('\n')).toBe(false)
    expect(readJsonFileSafe<typeof payload>(target)).toEqual(payload)

    // Default mode continues to pretty-print for small human-edited config files.
    const prettyTarget = join(dir, 'config.json')
    writeJsonFileAtomic(prettyTarget, payload)
    expect(readFileSync(prettyTarget, 'utf-8').includes('\n  ')).toBe(true)
  })

  test('backupMinIntervalMs refreshes missing .bak immediately and throttles subsequent refreshes', () => {
    const dir = makeTempDir()
    const target = join(dir, 'agent-sessions.json')
    const bak = `${target}.bak`

    writePersonalJsonFileAtomic(target, { step: 1 }, false, { compact: true, backupMinIntervalMs: 60_000 })
    // Second write creates .bak from step 1
    writePersonalJsonFileAtomic(target, { step: 2 }, false, { compact: true, backupMinIntervalMs: 60_000 })
    expect(JSON.parse(readFileSync(bak, 'utf-8'))).toEqual({ step: 1 })

    // Third write within throttle window keeps previous .bak intact instead of rewriting it
    writePersonalJsonFileAtomic(target, { step: 3 }, false, { compact: true, backupMinIntervalMs: 60_000 })
    expect(JSON.parse(readFileSync(bak, 'utf-8'))).toEqual({ step: 1 })
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ step: 3 })

    // Removing .bak forces immediate refresh even inside the window
    rmSync(bak)
    expect(shouldRefreshBackup(target, bak, 60_000)).toBe(true)
    writePersonalJsonFileAtomic(target, { step: 4 }, false, { compact: true, backupMinIntervalMs: 60_000 })
    expect(JSON.parse(readFileSync(bak, 'utf-8'))).toEqual({ step: 3 })
  })
})

describe('personal-session-index-writer', () => {
  test('coalesces burst schedules into one flush after debounce window', async () => {
    let flushes = 0
    const writer = createPersonalCoalescedWriter({
      debounceMs: 30,
      maxWaitMs: 200,
      onFlush: () => { flushes++ },
    })

    writer.schedule()
    writer.schedule()
    writer.schedule()
    expect(writer.isDirty()).toBe(true)
    expect(flushes).toBe(0)

    await new Promise((resolve) => setTimeout(resolve, 65))
    expect(flushes).toBe(1)
    expect(writer.isDirty()).toBe(false)
  })

  test('enforces maxWaitMs ceiling under continuous rapid updates', async () => {
    let flushes = 0
    const writer = createPersonalCoalescedWriter({
      debounceMs: 50,
      maxWaitMs: 80,
      onFlush: () => { flushes++ },
    })

    const interval = setInterval(() => writer.schedule(), 15)
    try {
      writer.schedule()
      await new Promise((resolve) => setTimeout(resolve, 130))
      expect(flushes).toBeGreaterThanOrEqual(1)
    } finally {
      clearInterval(interval)
      writer.markClean()
    }
  })

  test('flushNow persists synchronously and preserves dirty flag on failure for retry', () => {
    let shouldFail = true
    let flushes = 0
    const writer = createPersonalCoalescedWriter({
      debounceMs: 1_000,
      maxWaitMs: 5_000,
      onFlush: () => {
        if (shouldFail) throw new Error('disk full')
        flushes++
      },
    })

    writer.schedule()
    expect(() => writer.flushNow()).toThrow('disk full')
    expect(writer.isDirty()).toBe(true)

    shouldFail = false
    writer.flushNow()
    expect(flushes).toBe(1)
    expect(writer.isDirty()).toBe(false)
    // Idempotent when already clean
    writer.flushNow()
    expect(flushes).toBe(1)
  })
})
