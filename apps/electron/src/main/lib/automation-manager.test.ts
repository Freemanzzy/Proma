import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Automation } from '@proma/shared'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(runtime: { agentRuntime?: unknown } = {}, version = 4): string {
  const dir = mkdtempSync(join(tmpdir(), 'automation-migration-test-'))
  dirs.push(dir)
  const path = join(dir, 'automations.json')
  writeFileSync(path, JSON.stringify({
    version,
    automations: [{
      id: 'reuse-task', name: 'Synthetic reuse task', prompt: 'Synthetic prompt',
      workspaceId: 'test-workspace', active: true, scheduleType: 'interval',
      intervalMinutes: 60, sessionMode: 'reuse', permissionMode: 'bypassPermissions',
      createdAt: 1, updatedAt: 1, history: [], lastSessionId: 'pi-session-to-reuse',
      ...runtime,
    }],
  }))
  return path
}

// A fresh process resets the real manager cache on each load without adding a
// production test hook. Mock only the config path, never the migration or I/O.
function load(path: string): Automation & { agentRuntime?: unknown } {
  const output = execFileSync(process.execPath, ['--eval', `
    import { mock } from 'bun:test';
    const path = process.env.AUTOMATION_TEST_INDEX;
    if (!path) throw new Error('Missing isolated automation index');
    mock.module(${JSON.stringify(new URL('./config-paths.ts', import.meta.url).pathname)}, () => ({
      getAutomationsPath: () => path,
    }));
    const { listAutomations } = await import(${JSON.stringify(new URL('./automation-manager.ts', import.meta.url).href)});
    console.log('AUTOMATION_RESULT=' + JSON.stringify(listAutomations()[0]));
  `], {
    encoding: 'utf8',
    env: { ...process.env, HOME: join(path, '..'), AUTOMATION_TEST_INDEX: path },
  })
  const line = output.split('\n').find(line => line.startsWith('AUTOMATION_RESULT='))
  if (!line) throw new Error('Missing automation load result')
  return JSON.parse(line.slice('AUTOMATION_RESULT='.length))
}

function persisted(path: string): Automation & { agentRuntime?: unknown } {
  return JSON.parse(readFileSync(path, 'utf8')).automations[0]
}

describe('automation runtime migration preserves reusable Pi sessions', () => {
  test('keeps lastSessionId in a version 4 index when the legacy runtime field is absent', () => {
    const path = fixture()
    expect(load(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(persisted(path).lastSessionId).toBe('pi-session-to-reuse')
  })

  test('clears lastSessionId in a version 2 index without a runtime field', () => {
    const path = fixture({}, 2)
    expect(load(path).lastSessionId).toBeUndefined()
    expect(persisted(path)).not.toHaveProperty('lastSessionId')
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(4)
  })

  test('keeps lastSessionId in a version 3 index without a runtime field', () => {
    const path = fixture({}, 3)
    expect(load(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(persisted(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(4)
  })

  test('clears lastSessionId for a legacy non-Pi runtime and removes the field', () => {
    const path = fixture({ agentRuntime: 'claude' })
    const task = load(path)
    expect(task.lastSessionId).toBeUndefined()
    expect(task).not.toHaveProperty('agentRuntime')
    expect(persisted(path)).not.toHaveProperty('lastSessionId')
    expect(persisted(path)).not.toHaveProperty('agentRuntime')
  })

  test('keeps a Pi lastSessionId while removing the legacy runtime field', () => {
    const path = fixture({ agentRuntime: 'pi' })
    const task = load(path)
    expect(task.lastSessionId).toBe('pi-session-to-reuse')
    expect(task).not.toHaveProperty('agentRuntime')
    expect(persisted(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(persisted(path)).not.toHaveProperty('agentRuntime')
  })

  test('keeps lastSessionId on a second startup after the Pi field was removed', () => {
    const path = fixture({ agentRuntime: 'pi' })
    expect(load(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(persisted(path)).not.toHaveProperty('agentRuntime')
    const afterFirstStartup = readFileSync(path, 'utf8')
    expect(load(path).lastSessionId).toBe('pi-session-to-reuse')
    expect(readFileSync(path, 'utf8')).toBe(afterFirstStartup)
  })
})
