import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import {
  deletePersonalPiBindings,
  getPersonalPiBindingsPath,
  mergePersonalPiBindings,
  migrateInlinePiBindingsToSidecar,
  readPersonalPiBindings,
  slimSessionListForRenderer,
  slimSessionMetaForRenderer,
  writePersonalPiBindings,
} from './personal-pi-bindings-store'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-pi-bindings-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('personal-pi-bindings-store', () => {
  test('write, read, merge, and delete per-session sidecar cleanly', () => {
    const dir = makeTempDir()
    const id = 'session-alpha-123'

    expect(readPersonalPiBindings(id, dir)).toBeUndefined()

    const written = writePersonalPiBindings(id, { 'msg-1': 'entry-1' }, dir)
    expect(written).toEqual({ 'msg-1': 'entry-1' })

    const sidecarPath = getPersonalPiBindingsPath(id, dir)
    expect(existsSync(sidecarPath)).toBe(true)
    expect(readFileSync(sidecarPath, 'utf-8').includes('\n')).toBe(false)
    expect(readPersonalPiBindings(id, dir)).toEqual({ 'msg-1': 'entry-1' })

    const merged = mergePersonalPiBindings(id, { 'msg-2': 'entry-2' }, undefined, dir)
    expect(merged).toEqual({ 'msg-1': 'entry-1', 'msg-2': 'entry-2' })

    // Empty object removes sidecar rather than leaving empty files on disk.
    expect(writePersonalPiBindings(id, {}, dir)).toBeUndefined()
    expect(existsSync(sidecarPath)).toBe(false)

    // Delete removes sidecar and stray temp/bak siblings.
    writePersonalPiBindings(id, { 'msg-3': 'entry-3' }, dir)
    writeFileSync(`${sidecarPath}.tmp`, '{}')
    deletePersonalPiBindings(id, dir)
    expect(existsSync(sidecarPath)).toBe(false)
    expect(existsSync(`${sidecarPath}.tmp`)).toBe(false)
  })

  test('rejects unsafe session IDs on write and returns undefined on read', () => {
    const dir = makeTempDir()
    expect(readPersonalPiBindings('../escape', dir)).toBeUndefined()
    expect(() => writePersonalPiBindings('../escape', { a: 'b' }, dir)).toThrow()
  })

  test('migrateInlinePiBindingsToSidecar extracts inline bindings and preserves newer sidecar keys', () => {
    const dir = makeTempDir()
    // Pre-existing sidecar with newer value for a shared key
    writePersonalPiBindings('session-1', { 'msg-2': 'entry-newer' }, dir)

    const sessions: AgentSessionMeta[] = [
      {
        id: 'session-1',
        title: 'One',
        createdAt: 1,
        updatedAt: 2,
        piEntryBindings: { 'msg-1': 'entry-1', 'msg-2': 'entry-older' },
      },
      {
        id: 'session-2',
        title: 'Two',
        createdAt: 1,
        updatedAt: 2,
        piEntryBindings: {},
      },
      {
        id: 'session-3',
        title: 'Three',
        createdAt: 1,
        updatedAt: 2,
      },
    ]

    const migratedCount = migrateInlinePiBindingsToSidecar(sessions, dir)
    expect(migratedCount).toBe(2)
    expect('piEntryBindings' in sessions[0]!).toBe(false)
    expect('piEntryBindings' in sessions[1]!).toBe(false)
    expect(readPersonalPiBindings('session-1', dir)).toEqual({
      'msg-1': 'entry-1',
      'msg-2': 'entry-newer',
    })
    expect(readPersonalPiBindings('session-2', dir)).toBeUndefined()
  })

  test('slimSessionMetaForRenderer and slimSessionListForRenderer strip heavy main-only fields without mutating source', () => {
    const source: AgentSessionMeta = {
      id: 'session-heavy',
      title: 'Heavy',
      workspaceId: 'ws-1',
      createdAt: 1,
      updatedAt: 2,
      piSessionFile: '/tmp/pi.jsonl',
      piEntryBindings: { 'msg-1': 'entry-1' },
      delegationGoal: 'long prompt text',
      delegationRole: 'review',
    }

    const slim = slimSessionMetaForRenderer(source)
    expect(slim).toEqual({
      id: 'session-heavy',
      title: 'Heavy',
      workspaceId: 'ws-1',
      createdAt: 1,
      updatedAt: 2,
      delegationRole: 'review',
    })
    expect('piEntryBindings' in slim).toBe(false)
    expect('delegationGoal' in slim).toBe(false)
    expect('piSessionFile' in slim).toBe(false)
    // Original object untouched
    expect(source.delegationGoal).toBe('long prompt text')
    expect(slimSessionListForRenderer([source])).toEqual([slim])
  })
})
