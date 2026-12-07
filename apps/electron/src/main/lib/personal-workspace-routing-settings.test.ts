import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRoutingSettings, saveRoutingWorkspaceDescription } from './personal-workspace-routing-settings'

const folders: string[] = []
const stale = JSON.stringify({ staleOnly: 'preserve-backup', workspaceRouting: { enabled: true, workspaces: { stale: { description: 'Stale' } } } })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'proma-routing-settings-')); folders.push(root)
  const path = join(root, 'personal-settings.json')
  writeFileSync(path + '.bak', stale)
  writeFileSync(path + '.tmp', stale)
  return { root, path }
}
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }) })
function assertRecoveryFilesUnchanged(path: string) {
  expect(readFileSync(path + '.bak', 'utf8')).toBe(stale)
  expect(readFileSync(path + '.tmp', 'utf8')).toBe(stale)
}

describe('routing settings reads never recover or write files (P2 regression)', () => {
  test('only the valid primary is authoritative; no normalization is written back', () => {
    const { root, path } = fixture()
    const primary = '{ "newerUnbackedSetting": 29, "workspaceRouting": { "enabled": true, "workspaces": { "current": { "description": "Current" } } } }'
    writeFileSync(path, primary)
    expect(readRoutingSettings(path)).toEqual({ enabled: true, workspaces: { current: { description: 'Current' } } })
    expect(readFileSync(path, 'utf8')).toBe(primary)
    expect(readdirSync(root).sort()).toEqual(['personal-settings.json', 'personal-settings.json.bak', 'personal-settings.json.tmp'])
    assertRecoveryFilesUnchanged(path)
  })
  test('corrupt/empty/non-object primary rejects; valid .bak/.tmp stay untouched', () => {
    const { path } = fixture()
    for (const raw of ['{', '', '  ', 'null', '[]']) {
      writeFileSync(path, raw)
      expect(() => readRoutingSettings(path)).toThrow('主文件')
      expect(readFileSync(path, 'utf8')).toBe(raw)
      assertRecoveryFilesUnchanged(path)
    }
  })
  test('missing primary keeps routing disabled; does not promote recovery files or create a primary', () => {
    const { root, path } = fixture()
    expect(readRoutingSettings(path).enabled).toBe(false)
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['personal-settings.json.bak', 'personal-settings.json.tmp'])
    assertRecoveryFilesUnchanged(path)
  })
  test('a disabled primary cannot be re-enabled by stale recovery files', () => {
    const { path } = fixture()
    const disabled = '{"workspaceRouting":{"enabled":false}}'
    writeFileSync(path, disabled)
    expect(readRoutingSettings(path).enabled).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(disabled)
    assertRecoveryFilesUnchanged(path)
  })
  test('confirmed description writer shares strict primary parsing and never restores old backups', () => {
    const { path } = fixture()
    const raw = '{"newerUnbackedSetting":'
    writeFileSync(path, raw)
    expect(() => saveRoutingWorkspaceDescription(path, 'actual-slug', 'Ongoing project')).toThrow('主文件')
    expect(readFileSync(path, 'utf8')).toBe(raw)
    assertRecoveryFilesUnchanged(path)
  })
})
