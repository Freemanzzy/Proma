import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS,
  resolveEffectiveAutoCompactionTriggerTokens,
  readPersonalCompactionSettings,
  resolvePersonalCompactionSettings,
  savePersonalCompactionSettings,
} from './personal-compaction-settings'

const folders: string[] = []
function fixture(): string {
  const folder = join(tmpdir(), `proma-compaction-settings-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(folder, { recursive: true })
  folders.push(folder)
  return join(folder, 'personal-settings.json')
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('personal compaction settings', () => {
  it('defaults to the 400K cap and resolves only boolean values', () => {
    expect(resolvePersonalCompactionSettings(undefined)).toEqual({ autoCompactionCap400k: true })
    expect(resolvePersonalCompactionSettings({})).toEqual({ autoCompactionCap400k: true })
    expect(resolvePersonalCompactionSettings({ autoCompactionCap400k: false })).toEqual({ autoCompactionCap400k: false })
    expect(resolvePersonalCompactionSettings({ autoCompactionCap400k: 'false' })).toEqual({ autoCompactionCap400k: true })
  })

  it('reads missing, malformed, and non-object primary settings safely as enabled', () => {
    const path = fixture()
    expect(readPersonalCompactionSettings(path)).toEqual({ autoCompactionCap400k: true })
    for (const raw of ['{', 'null', '[]']) {
      writeFileSync(path, raw)
      expect(readPersonalCompactionSettings(path)).toEqual({ autoCompactionCap400k: true })
    }
  })

  it('preserves unrelated settings with an atomic update', () => {
    const path = fixture()
    const raw = { workspaceRouting: { enabled: true }, delegationCheckpoint: { enabled: false }, keep: 17 }
    writeFileSync(path, JSON.stringify(raw))
    expect(savePersonalCompactionSettings({ autoCompactionCap400k: false }, path)).toEqual({ autoCompactionCap400k: false })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...raw, autoCompactionCap400k: false })
  })

  it('rejects writes to damaged primary settings without modifying or recovering them', () => {
    const path = fixture()
    const damaged = '{"workspaceRouting":'
    writeFileSync(path, damaged)
    writeFileSync(`${path}.bak`, JSON.stringify({ autoCompactionCap400k: false }))
    writeFileSync(`${path}.tmp`, JSON.stringify({ autoCompactionCap400k: false }))
    expect(() => savePersonalCompactionSettings({ autoCompactionCap400k: false }, path)).toThrow()
    expect(readFileSync(path, 'utf8')).toBe(damaged)
    expect(existsSync(`${path}.bak`)).toBe(true)
    expect(existsSync(`${path}.tmp`)).toBe(true)
  })
})

describe('effective auto-compaction trigger', () => {
  it('combines Feishu and global triggers using the stricter threshold', () => {
    expect(resolveEffectiveAutoCompactionTriggerTokens({ hasFeishuBinding: true })).toBe(120_000)
    expect(resolveEffectiveAutoCompactionTriggerTokens({ hasFeishuBinding: false })).toBe(PERSONAL_AUTO_COMPACTION_CAP_400K_TOKENS)
    expect(resolveEffectiveAutoCompactionTriggerTokens({ hasFeishuBinding: true, settings: { autoCompactionCap400k: false } })).toBe(120_000)
    expect(resolveEffectiveAutoCompactionTriggerTokens({ hasFeishuBinding: false, settings: { autoCompactionCap400k: false } })).toBeUndefined()
  })
})
