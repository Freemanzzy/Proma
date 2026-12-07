import { afterEach, describe, expect, test } from 'bun:test'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, win32 } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import {
  collectReorgSessionTree, parseWorkspaceReorgPlan, resolveReorgId, runWorkspaceReorg,
  WorkspaceReorgExecutionError, type WorkspaceReorgPlan,
} from './personal-workspace-reorg'

const temporary: string[] = []
const NOW = 1_797_000_000_000
const ROOT_ID = 'root-00000001'
const CHILD_ID = 'child-00000001'
const GRAND_ID = 'grand-00000001'
const FORK_ID = 'fork-00000001'
const AUTO_ID = 'automation-00000001'
const HIST_ID = 'history-00000001'
const LAST_ID = 'last-00000001'
const workspaces = [
  { id: 'ws-default', slug: 'default', name: '默认', createdAt: 1, updatedAt: 2 },
  { id: 'ws-moon', slug: 'moonsay', name: 'Moonsay', createdAt: 1, updatedAt: 2 },
]
function session(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title: id, workspaceId: 'ws-default', createdAt: 1, updatedAt: 2, ...extra }
}
function writeJson(path: string, value: unknown): void { writeFileSync(path, JSON.stringify(value, null, 2)) }
function load(path: string): any { return JSON.parse(readFileSync(path, 'utf8')) }
function write(path: string, content = 'fixture'): void { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content) }
function fixture(): { home: string; config: string; root: string } {
  const home = mkdtempSync(join(tmpdir(), 'proma-personal-reorg-'))
  temporary.push(home)
  const config = join(home, '.proma')
  const root = join(config, 'agent-workspaces')
  for (const workspace of workspaces) mkdirSync(join(root, workspace.slug), { recursive: true })
  writeJson(join(config, 'agent-workspaces.json'), { version: 2, workspaces, unknownWorkspaceIndex: 'keep' })
  const sessions = [
    session(ROOT_ID, { sdkSessionId: 'old-sdk', piSessionFile: '/old/pi.jsonl', piEntryBindings: { ui: 'entry' }, confinedOrigin: true,
      activeWorktree: { path: '/old/worktree', branch: 'old' }, custom: 'preserve' }),
    session(CHILD_ID, { sourceDelegationId: 'delegation-1', parentSessionId: ROOT_ID, rootSessionId: ROOT_ID, sdkSessionId: 'child-sdk' }),
    session(GRAND_ID, { sourceDelegationId: 'delegation-2', parentSessionId: CHILD_ID, rootSessionId: ROOT_ID }),
    session(FORK_ID, { parentSessionId: ROOT_ID, rootSessionId: ROOT_ID }),
    session(HIST_ID, { sourceAutomationId: AUTO_ID }),
    session(LAST_ID),
  ]
  writeJson(join(config, 'agent-sessions.json'), { version: 2, sessions, openAIThinkingDefaultEnabledMigrationCompleted: true, unknownSessionIndex: 'keep' })
  writeJson(join(config, 'automations.json'), { version: 4, unknownAutomationIndex: 'keep', automations: [{
    id: AUTO_ID, name: 'automation fixture', prompt: 'never log this prompt', workspaceId: 'ws-default',
    sessionMode: 'reuse', lastSessionId: LAST_ID, lastRunAt: NOW - 100, sourceSessionId: FORK_ID,
    runHistory: [{ sessionId: HIST_ID, runAt: 1, status: 'success' }], active: true, nextRunAt: NOW + 100,
    createdAt: 1, updatedAt: 2, runCount: 7,
  }] })
  for (const item of sessions) write(join(root, 'default', String(item.id), 'note.md'), String(item.id))
  write(join(config, 'agent-sessions', `${ROOT_ID}.jsonl`), '{"type":"user","message":"keep in global storage"}\n')
  return { home, config, root }
}
function snapshot(path: string): Record<string, string> {
  const files: Record<string, string> = {}
  const visit = (current: string): void => {
    const st = lstatSync(current)
    const rel = relative(path, current)
    files[rel] = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'directory' : readFileSync(current).toString('base64')
    if (st.isDirectory()) for (const name of readdirSync(current).sort()) visit(join(current, name))
  }
  visit(path)
  return files
}
function apply(config: string, plan: WorkspaceReorgPlan, extra: Parameters<typeof runWorkspaceReorg>[1] = {}) {
  return runWorkspaceReorg(plan, { configDir: config, apply: true, skipRunningCheck: true, now: () => NOW, ...extra })
}
function meta(config: string, id: string): any { return load(join(config, 'agent-sessions.json')).sessions.find((item: any) => item.id === id) }
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

// Keep tests independent from the full-suite's global electron/os mocks by loading
// the real upstream managers in a NEW Bun process, under a throwaway HOME only.
function runUpstream(home: string, operation: string): void {
  const script = `
    import { mock } from 'bun:test';
    import * as os from 'node:os';
    mock.module('node:os', () => ({...os, homedir: () => process.env.HOME}));
    mock.module('electron', () => ({
      app: {isPackaged: true, getPath: () => process.env.HOME}, BrowserWindow: class {},
      clipboard: {}, dialog: {}, nativeImage: {createFromPath: () => ({})}, nativeTheme: {},
      powerMonitor: {}, powerSaveBlocker: {}, screen: {}, shell: {},
      safeStorage: {isEncryptionAvailable: () => false, encryptString: s => Buffer.from(s), decryptString: b => b.toString('utf8')}
    }));
    Date.now = () => ${NOW};
    const sessions = await import(${JSON.stringify(join(import.meta.dir, 'agent-session-manager.ts'))});
    const workspaces = await import(${JSON.stringify(join(import.meta.dir, 'agent-workspace-manager.ts'))});
    ${operation}
  `
  const env = { ...process.env, HOME: home, PROMA_DEV: '0' }
  delete (env as Record<string, string | undefined>).PROMA_DEV_DATA_DIR_NAME
  const result = Bun.spawnSync([process.execPath, '-e', script], { env, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`isolated upstream exited ${result.exitCode}: ${result.stderr.toString().slice(-3000)}`)
}

describe('strict plan schema and complete read-only preflight', () => {
  test('rejects unknown keys, bad version, missing fields and wrong arrays', () => {
    for (const plan of [{ version: 2 }, { version: 1, typo: [] }, { version: 1, files: {} },
      { version: 1, sessions: [{ id: ROOT_ID }] }, { version: 1, workspaces: [{ slug: '../bad', name: 'bad' }] },
      { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay', typo: 1 }] }]) {
      expect(() => parseWorkspaceReorgPlan(plan)).toThrow()
    }
    expect(parseWorkspaceReorgPlan({ version: 1 })).toEqual({ version: 1 })
  })
  test('full IDs win; prefixes must be at least 8 characters and unambiguous', () => {
    const items = [{ id: 'aaaaaaaa-1' }, { id: 'aaaaaaaa-2' }, { id: 'bbbbbbbb-1' }, { id: 'short' }]
    expect(resolveReorgId(items, 'aaaaaaaa-1', 'fixture').id).toBe('aaaaaaaa-1')
    expect(resolveReorgId(items, 'bbbbbbbb', 'fixture').id).toBe('bbbbbbbb-1')
    expect(resolveReorgId(items, 'short', 'fixture').id).toBe('short')
    expect(() => resolveReorgId(items, 'aaaaaaaa', 'fixture')).toThrow('匹配 2 项')
    expect(() => resolveReorgId(items, 'aaaaaaa', 'fixture')).toThrow('至少需要 8 位')
    expect(() => resolveReorgId(items, 'cccccccc', 'fixture')).toThrow('匹配 0 项')
  })
  test('invalid LAST item prevents all writes, including workspace creation and backup', () => {
    const { config } = fixture()
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
      sessions: [{ id: ROOT_ID, to: 'new' }], automations: [{ id: 'nonexistent', to: 'new' }] })).toThrow()
    expect(snapshot(config)).toEqual(before)
  })
  test('ambiguous ID and conflicting delegated child assignments fail with zero writes', () => {
    const { config } = fixture()
    const data = load(join(config, 'agent-sessions.json'))
    data.sessions.push(session('root-00000002'))
    writeJson(join(config, 'agent-sessions.json'), data)
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, sessions: [{ id: 'root-000', to: 'moonsay' }] })).toThrow('匹配 2 项')
    expect(() => apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }, { id: CHILD_ID, to: 'default' }] })).toThrow('不同工作区')
    expect(snapshot(config)).toEqual(before)
  })
  test('dry-run is zero-write, prints every operation and never runs process check', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/project/readme.md'))
    const before = snapshot(config)
    const printed: string[] = []
    const result = runWorkspaceReorg({ version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
      sessions: [{ id: ROOT_ID, to: 'new' }], files: [{ from: 'default/workspace-files/project', to: 'new/workspace-files/project' }] },
    { configDir: config, print: line => printed.push(line), isRunning: () => { throw new Error('must not call') } })
    expect(result.mode).toBe('dry-run')
    expect(result.workspaces[0]!.workspace.slug).toBe('new-workspace')
    expect(result.steps.length).toBe(5)
    expect(printed.length).toBe(6)
    expect(snapshot(config)).toEqual(before)
  })
  test('running Proma refuses apply before backups or lock writes', () => {
    const { config } = fixture()
    const before = snapshot(config)
    expect(() => apply(config, { version: 1 }, { skipRunningCheck: false, isRunning: () => true })).toThrow('正在运行')
    expect(snapshot(config)).toEqual(before)
  })
  test('singleton lock and another reorg writer refuse without changes', () => {
    const { config } = fixture()
    write(join(config, '.workspace-reorg.lock'), 'other writer')
    const before = snapshot(config)
    expect(() => apply(config, { version: 1 })).toThrow()
    expect(snapshot(config)).toEqual(before)
    rmSync(join(config, '.workspace-reorg.lock'))
    symlinkSync('stale-pid', join(config, 'SingletonLock'))
    const locked = snapshot(config)
    expect(() => apply(config, { version: 1 })).toThrow('单实例锁')
    expect(snapshot(config)).toEqual(locked)
  })
  test('rejects malformed or legacy indexes instead of implicitly migrating them', () => {
    const { config } = fixture()
    const data = load(join(config, 'automations.json'))
    data.version = 2
    writeJson(join(config, 'automations.json'), data)
    const before = snapshot(config)
    expect(() => apply(config, { version: 1 })).toThrow('不支持的索引版本')
    expect(snapshot(config)).toEqual(before)
  })
})

describe('upstream-compatible workspace and session semantics', () => {
  test('moves only delegated tree; clears cwd-bound fields; global JSONL stays in place', () => {
    const { config, root } = fixture()
    const originalJsonl = readFileSync(join(config, 'agent-sessions', `${ROOT_ID}.jsonl`), 'utf8')
    const result = apply(config, { version: 1, sessions: [{ id: 'root-000', to: 'Moonsay' }] })
    expect(result.status).toBe('completed')
    for (const id of [ROOT_ID, CHILD_ID, GRAND_ID]) {
      const moved = meta(config, id)
      expect(moved.workspaceId).toBe('ws-moon')
      expect(moved.updatedAt).toBe(NOW)
      for (const key of ['sdkSessionId', 'piSessionFile', 'piEntryBindings', 'activeWorktree', 'confinedOrigin']) expect(key in moved).toBe(false)
      expect(existsSync(join(root, 'default', id))).toBe(false)
      expect(readFileSync(join(root, 'moonsay', id, 'note.md'), 'utf8')).toBe(id)
    }
    expect(meta(config, ROOT_ID).custom).toBe('preserve')
    expect(meta(config, FORK_ID).workspaceId).toBe('ws-default')
    expect(load(join(config, 'agent-sessions.json')).unknownSessionIndex).toBe('keep')
    expect(readFileSync(join(config, 'agent-sessions', `${ROOT_ID}.jsonl`), 'utf8')).toBe(originalJsonl)
  })
  test('same fixture yields EXACT persisted metadata and workbench output as upstream move', () => {
    const ours = fixture()
    const upstreamHome = mkdtempSync(join(tmpdir(), 'proma-personal-reorg-parity-'))
    temporary.push(upstreamHome)
    cpSync(ours.config, join(upstreamHome, '.proma'), { recursive: true })
    runUpstream(upstreamHome, `sessions.moveSessionToWorkspace(${JSON.stringify(ROOT_ID)}, 'ws-moon')`)
    apply(ours.config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })
    expect(load(join(ours.config, 'agent-sessions.json'))).toEqual(load(join(upstreamHome, '.proma', 'agent-sessions.json')))
    expect(snapshot(ours.root)).toEqual(snapshot(join(upstreamHome, '.proma/agent-workspaces')))
  })
  test('tree root matches upstream rootSessionId rule even if direct parent is absent', () => {
    const items = [session(ROOT_ID), session(CHILD_ID, { sourceDelegationId: 'd', rootSessionId: ROOT_ID, parentSessionId: 'missing' }),
      session(GRAND_ID, { sourceDelegationId: 'd2', parentSessionId: CHILD_ID }), session(FORK_ID, { parentSessionId: ROOT_ID })] as unknown as AgentSessionMeta[]
    expect([...collectReorgSessionTree(items, ROOT_ID)]).toEqual([ROOT_ID, CHILD_ID, GRAND_ID])
  })
  test('new workspace slug, default Skills filtering and lazy AGENTS/MEMORY match upstream create', () => {
    const ours = fixture()
    write(join(ours.config, 'default-skills/kept/SKILL.md'), '---\nname: kept\n---\n')
    write(join(ours.config, 'default-skills/kept/scripts/run.ts'))
    write(join(ours.config, 'default-skills/kept/node_modules/package.js'))
    write(join(ours.config, 'default-skills/brainstorming/SKILL.md'))
    const upstreamHome = mkdtempSync(join(tmpdir(), 'proma-personal-reorg-create-parity-'))
    temporary.push(upstreamHome)
    cpSync(ours.config, join(upstreamHome, '.proma'), { recursive: true })
    runUpstream(upstreamHome, `await workspaces.createAgentWorkspace('Parity Workspace')`)
    const result = apply(ours.config, { version: 1, workspaces: [{ slug: 'alias', name: 'Parity Workspace' }],
      sessions: [{ id: ROOT_ID, to: 'alias' }] })
    expect(result.workspaces[0]!.workspace.slug).toBe('parity-workspace')
    const actual = load(join(ours.config, 'agent-workspaces.json')).workspaces[0]
    const expected = load(join(upstreamHome, '.proma', 'agent-workspaces.json')).workspaces[0]
    expect({ ...actual, id: 'normalize-random-id' }).toEqual({ ...expected, id: 'normalize-random-id' })
    expect(snapshot(join(ours.root, 'parity-workspace/skills'))).toEqual(snapshot(join(upstreamHome, '.proma/agent-workspaces/parity-workspace/skills')))
    expect(existsSync(join(ours.root, 'parity-workspace/AGENTS.md'))).toBe(false)
    expect(existsSync(join(ours.root, 'parity-workspace/memory/MEMORY.md'))).toBe(false)
    expect(meta(ours.config, ROOT_ID).workspaceId).toBe(actual.id)
  })
  test('empty-template getter layout, reserved/non-ASCII names and slug collisions match upstream', () => {
    for (const name of ['Empty Workspace', 'CON', '纯中文', 'Default']) {
      const ours = fixture()
      const upstreamHome = mkdtempSync(join(tmpdir(), 'proma-personal-reorg-empty-parity-'))
      temporary.push(upstreamHome)
      cpSync(ours.config, join(upstreamHome, '.proma'), { recursive: true })
      runUpstream(upstreamHome, `await workspaces.createAgentWorkspace(${JSON.stringify(name)})`)
      const result = apply(ours.config, { version: 1, workspaces: [{ slug: 'alias', name }] })
      const actual = load(join(ours.config, 'agent-workspaces.json')).workspaces[0]
      const expected = load(join(upstreamHome, '.proma', 'agent-workspaces.json')).workspaces[0]
      expect({ ...actual, id: 'normalized' }).toEqual({ ...expected, id: 'normalized' })
      expect(result.workspaces[0]!.workspace.slug).toBe(expected.slug)
      expect(snapshot(join(ours.root, actual.slug))).toEqual(snapshot(join(upstreamHome, '.proma/agent-workspaces', expected.slug)))
      expect(statSync(join(ours.config, 'default-skills')).isDirectory()).toBe(true)
      expect(statSync(join(upstreamHome, '.proma/default-skills')).isDirectory()).toBe(true)
    }
  })
  test('planned default Skills targets and file parents participate in zero-write preflight', () => {
    const { config, root } = fixture()
    write(join(config, 'default-skills/kept/SKILL.md'), 'template')
    write(join(root, 'default/workspace-files/a.md'), 'source')
    const before = snapshot(config)
    for (const to of ['new/skills/kept', 'new/skills', 'new/SKILLS/kept/SKILL.md', 'new/skills/kept/SKILL.md/child']) {
      expect(() => apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
        files: [{ from: 'default/workspace-files/a.md', to }] })).toThrow('默认 Skills 冲突')
      expect(snapshot(config)).toEqual(before)
    }
    expect(() => apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
      removeEmptyDirs: ['new/skills/kept/SKILL.md'] })).toThrow('默认 Skills 冲突')
    expect(snapshot(config)).toEqual(before)
    const allowed = apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
      files: [{ from: 'default/workspace-files/a.md', to: 'new/skills/kept/new.md' }] })
    expect(allowed.status).toBe('completed')
    expect(readFileSync(join(root, 'new-workspace/skills/kept/SKILL.md'), 'utf8')).toBe('template')
    expect(readFileSync(join(root, 'new-workspace/skills/kept/new.md'), 'utf8')).toBe('source')
  })
  test('shared Skills mode skips workspace copies; display rename never changes slug', () => {
    const { config, root } = fixture()
    mkdirSync(join(config, 'shared-skills'))
    mkdirSync(join(config, 'shared-skills-inactive'))
    write(join(config, 'default-skills/kept/SKILL.md'))
    const result = apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'Another Workspace' }],
      renameWorkspaces: [{ slug: 'moonsay', name: 'Moon Renamed' }], sessions: [{ id: ROOT_ID, to: 'Moon Renamed' }] })
    expect(result.workspaces[0]!.workspace.slug).toBe('another-workspace')
    expect(existsSync(join(root, 'another-workspace/skills'))).toBe(false)
    const renamed = load(join(config, 'agent-workspaces.json')).workspaces.find((item: any) => item.id === 'ws-moon')
    expect(renamed).toEqual({ ...workspaces[1], name: 'Moon Renamed', updatedAt: NOW })
    expect(existsSync(join(root, 'moonsay', ROOT_ID))).toBe(true)
  })
  test('existing slug/name are reused and ambiguous alias is rejected', () => {
    const { config } = fixture()
    const result = apply(config, { version: 1, workspaces: [{ slug: 'alias', name: 'Moonsay' }], sessions: [{ id: ROOT_ID, to: 'alias' }] })
    expect(result.workspaces[0]!.workspace.id).toBe('ws-moon')
    expect(load(join(config, 'agent-workspaces.json')).workspaces.length).toBe(2)
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, workspaces: [{ slug: 'Moonsay'.toLowerCase(), name: 'Not renamed' }, { slug: 'default', name: 'Moonsay' }],
      sessions: [{ id: ROOT_ID, to: 'Not renamed' }] })).toThrow()
    expect(snapshot(config)).toEqual(before)
  })
  test('workbench files are rejected instead of being published as cwd directories', () => {
    const { config, root } = fixture()
    rmSync(join(root, 'default', ROOT_ID), { recursive: true })
    write(join(root, 'default', ROOT_ID), 'not a directory')
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })).toThrow('工作台不是目录')
    expect(snapshot(config)).toEqual(before)
  })
  test('session destination conflict refuses even if empty (upstream would delete it)', () => {
    const { config, root } = fixture()
    mkdirSync(join(root, 'moonsay', ROOT_ID))
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })).toThrow('拒绝覆盖')
    expect(snapshot(config)).toEqual(before)
  })
  test('missing source plus preexisting target needs a matching interrupted journal', () => {
    const { config, root } = fixture()
    rmSync(join(root, 'default', ROOT_ID), { recursive: true })
    write(join(root, 'moonsay', ROOT_ID, 'unrelated.md'), 'do not adopt')
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })).toThrow('拒绝接管')
    expect(snapshot(config)).toEqual(before)
  })
  test('missing source workbench gets an empty target workbench, as upstream does', () => {
    const { config, root } = fixture()
    rmSync(join(root, 'default', ROOT_ID), { recursive: true })
    apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })
    expect(statSync(join(root, 'moonsay', ROOT_ID)).isDirectory()).toBe(true)
  })
})

describe('automation and Feishu consistency', () => {
  test('automation moves sourceAutomationId histories, runHistory and legacy last pointer but not source template', () => {
    const { config, root } = fixture()
    const before = load(join(config, 'automations.json'))
    const result = apply(config, { version: 1, automations: [{ id: 'automation', to: 'moonsay' }] })
    expect(result.status).toBe('completed')
    const after = load(join(config, 'automations.json'))
    expect(after).toEqual({ ...before, automations: [{ ...before.automations[0], workspaceId: 'ws-moon', updatedAt: NOW }] })
    for (const id of [HIST_ID, LAST_ID]) {
      expect(meta(config, id).workspaceId).toBe('ws-moon')
      expect(existsSync(join(root, 'moonsay', id, 'note.md'))).toBe(true)
    }
    expect(meta(config, FORK_ID).workspaceId).toBe('ws-default')
    expect(after.version).toBe(4)
    expect(after.automations[0].lastSessionId).toBe(LAST_ID)
    expect(after.automations[0].runCount).toBe(7)
  })
  test('daily mode and v3 Pi-only index keep lastSessionId, nextRunAt and run history unchanged', () => {
    const { config } = fixture()
    const data = load(join(config, 'automations.json'))
    data.version = 3
    data.automations[0].sessionMode = 'daily'
    writeJson(join(config, 'automations.json'), data)
    apply(config, { version: 1, automations: [{ id: AUTO_ID, to: 'moonsay' }] })
    const actual = load(join(config, 'automations.json'))
    expect(actual).toEqual({ ...data, automations: [{ ...data.automations[0], workspaceId: 'ws-moon', updatedAt: NOW }] })
  })
  test('conflicting automation and explicit historical session targets fail before any write', () => {
    const { config } = fixture()
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, sessions: [{ id: HIST_ID, to: 'default' }], automations: [{ id: AUTO_ID, to: 'moonsay' }] })).toThrow('不同工作区')
    expect(snapshot(config)).toEqual(before)
  })
  test('updates and backs up legacy and multi-bot bindings, including descendants; preserves other fields', () => {
    const { config } = fixture()
    const bindings = [
      { sessionId: ROOT_ID, workspaceId: 'ws-default', source: 'session-mirror', chatId: 'fixture-chat', custom: 'keep' },
      { sessionId: CHILD_ID, workspaceId: 'ws-default', chatId: 'fixture-child' },
      { sessionId: FORK_ID, workspaceId: 'ws-default', chatId: 'fixture-fork' },
    ]
    for (const name of ['feishu-bindings.json', 'feishu-bindings-fixture.json']) writeJson(join(config, name), bindings)
    const result = apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })
    for (const name of ['feishu-bindings.json', 'feishu-bindings-fixture.json']) {
      expect(load(join(config, name))).toEqual(bindings.map((row, i) => i < 2 ? { ...row, workspaceId: 'ws-moon' } : row))
      expect(load(join(result.backupDir!, name))).toEqual(bindings)
    }
    const log = readFileSync(join(result.backupDir!, 'result.json'), 'utf8')
    expect(log).not.toContain('fixture-chat')
    expect(log).not.toContain('never log this prompt')
  })
})

describe('file boundaries, backups, idempotency and interruption', () => {
  test('rejects absolute paths, dot traversal, symlink ancestors/leaves and target overwrite', () => {
    const { config, root, home } = fixture()
    write(join(root, 'default/workspace-files/project/a.md'), 'source')
    write(join(root, 'moonsay/workspace-files/existing/a.md'), 'target')
    write(join(home, 'outside/secret.md'), 'outside')
    symlinkSync(join(home, 'outside'), join(root, 'default/link'))
    symlinkSync(join(home, 'outside'), join(root, 'moonsay/link'))
    symlinkSync(join(home, 'outside/secret.md'), join(root, 'default/workspace-files/project/linked.md'))
    const before = snapshot(config)
    for (const move of [
      { from: '../outside', to: 'moonsay/ok' }, { from: '/tmp/file', to: 'moonsay/ok' },
      { from: 'default/workspace-files/../project', to: 'moonsay/ok' },
      { from: 'default/link', to: 'moonsay/ok' },
      { from: 'default/workspace-files/project/a.md', to: 'moonsay/link/a.md' },
      { from: 'default/workspace-files/project/a.md', to: 'moonsay/workspace-files/existing/a.md' },
    ]) expect(() => apply(config, { version: 1, files: [move] })).toThrow()
    expect(snapshot(config)).toEqual(before)
    expect(readFileSync(join(home, 'outside/secret.md'), 'utf8')).toBe('outside')
  })
  test('internal absolute links are renamed without dereference; warning/log counts all with at most 3 path-only examples', () => {
    const { config, root, home } = fixture()
    const secretTarget = join(home, 'absolute-target-private/data.dat')
    write(secretTarget, 'external unchanged')
    for (let i = 0; i < 5; i++) symlinkSync(secretTarget, join(root, 'default', ROOT_ID, `abs-${i}`))
    // An external directory contains an unsafe relative link: it must NOT be traversed.
    symlinkSync('../../outside', join(home, 'absolute-target-private/outside-relative'))
    symlinkSync(join(home, 'absolute-target-private'), join(root, 'default', ROOT_ID, 'directory-link'))
    symlinkSync(secretTarget, join(root, 'default', CHILD_ID, 'child-link'))
    const plan: WorkspaceReorgPlan = { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] }
    const before = snapshot(config)
    const dry = runWorkspaceReorg(plan, { configDir: config })
    expect(snapshot(config)).toEqual(before)
    expect(dry.warnings).toHaveLength(1)
    expect(dry.warnings[0]).toContain('7 个符号链接')
    const examples = JSON.parse(dry.warnings[0]!.split(': ')[1]!)
    expect(examples).toHaveLength(3)
    expect(examples).toEqual([0, 1, 2].map(i => `default/${ROOT_ID}/abs-${i}`))
    expect(dry.warnings[0]).not.toContain('absolute-target-private')
    const applied = apply(config, plan)
    expect(applied.warnings).toEqual(dry.warnings)
    expect(readlinkSync(join(root, 'moonsay', ROOT_ID, 'abs-0'))).toBe(secretTarget)
    expect(lstatSync(join(root, 'moonsay', ROOT_ID, 'directory-link')).isSymbolicLink()).toBe(true)
    expect(readFileSync(secretTarget, 'utf8')).toBe('external unchanged')
    const log = load(join(applied.backupDir!, 'result.json'))
    expect(log.warnings).toEqual(dry.warnings)
    expect(JSON.stringify(log)).not.toContain('absolute-target-private')
  })
  test('internal relative links, directory aliases and relative chains remain valid inside the renamed tree', () => {
    const { config, root } = fixture()
    const project = join(root, 'default/workspace-files/project')
    write(join(project, 'inner/data.md'), 'inside')
    mkdirSync(join(project, 'sub'))
    symlinkSync('../inner/data.md', join(project, 'sub/direct'))
    symlinkSync('inner', join(project, 'alias'))
    symlinkSync('../alias/data.md', join(project, 'sub/chained'))
    symlinkSync('..', join(project, 'sub/back-to-root'))
    const result = apply(config, { version: 1, files: [{ from: 'default/workspace-files/project', to: 'moonsay/workspace-files/renamed' }] })
    const moved = join(root, 'moonsay/workspace-files/renamed')
    expect(result.warnings[0]).toContain('4 个符号链接')
    expect(readlinkSync(join(moved, 'sub/direct'))).toBe('../inner/data.md')
    expect(readFileSync(join(moved, 'sub/direct'), 'utf8')).toBe('inside')
    expect(readFileSync(join(moved, 'sub/chained'), 'utf8')).toBe('inside')
    expect(readFileSync(join(moved, 'sub/back-to-root/inner/data.md'), 'utf8')).toBe('inside')
  })
  test('relative links cannot leave and re-enter the moving tree or resolve through absolute links', () => {
    for (const kind of ['outside', 're-enter', 'absolute-chain', 'loop']) {
      const { config, root, home } = fixture()
      const project = join(root, 'default/workspace-files/project')
      write(join(project, 'data.md'), 'inside')
      write(join(home, 'private-external.dat'), 'outside')
      if (kind === 'outside') symlinkSync('../private-external.dat', join(project, 'relative'))
      if (kind === 're-enter') symlinkSync('../project/data.md', join(project, 'relative'))
      if (kind === 'absolute-chain') {
        symlinkSync(join(home, 'private-external.dat'), join(project, 'absolute'))
        symlinkSync('absolute', join(project, 'relative'))
      }
      if (kind === 'loop') {
        symlinkSync('second', join(project, 'relative'))
        symlinkSync('relative', join(project, 'second'))
      }
      const before = snapshot(config)
      let error: Error | undefined
      try { apply(config, { version: 1, files: [{ from: 'default/workspace-files/project', to: 'moonsay/workspace-files/moved' }] }) }
      catch (caught) { error = caught as Error }
      expect(error?.message).toContain('内部相对符号链接')
      expect(error?.message).not.toContain('private-external.dat')
      expect(snapshot(config)).toEqual(before)
    }
  })
  test('Windows relative-link checks recognize both separators before any outside filesystem lookup', () => {
    // Compile the actual private functions with win32 path operations, not a port
    // of their logic. No Windows filesystem or production data is accessed.
    const source = readFileSync(join(import.meta.dir, 'personal-workspace-reorg.ts'), 'utf8')
    const boundary = source.slice(source.indexOf('function inside('), source.indexOf('/** Reject all symlink path components'))
    const check = source.slice(source.indexOf('function validateRelativeLink('), source.indexOf('/** rename moves link entries'))
    const body = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${boundary}\n${check}`)
    const calls: string[] = []
    const links = new Map<string, string>()
    const make = new Function('relative', 'dirname', 'join', 'isAbsolute', 'sep', 'lstatSync', 'readlinkSync', `${body}; return validateRelativeLink;`)
    const validate = make(win32.relative, win32.dirname, win32.join, win32.isAbsolute, '\\',
      (path: string) => { calls.push(path); return { isSymbolicLink: () => links.has(path) } },
      (path: string) => links.get(path)!) as (root: string, link: string, target: string) => void
    const root = 'C:\\tree'
    for (const target of ['../outside', '..\\outside', 'sub/../../outside', 'sub\\..\\..\\outside']) {
      calls.length = 0
      expect(() => validate(root, `${root}\\link`, target)).toThrow('被移动树外')
      expect(calls.every(path => !win32.relative(root, path).startsWith('..'))).toBe(true)
    }
    for (const target of ['../outside', '..\\outside']) {
      calls.length = 0
      links.set(`${root}\\alias`, target)
      expect(() => validate(root, `${root}\\link`, 'alias')).toThrow('被移动树外')
      expect(calls).toEqual([`${root}\\alias`])
    }
    links.clear()
    expect(() => validate(root, `${root}\\nested\\link`, '..\\data.md')).not.toThrow()
    expect(() => validate(root, `${root}\\nested\\link`, '../data.md')).not.toThrow()
  })
  test('the moving root, its ancestors and target ancestors must still not be symlinks', () => {
    const { config, root } = fixture()
    const project = join(root, 'default/workspace-files/project')
    write(join(project, 'data.md'))
    symlinkSync(project, join(root, 'default/root-link'))
    symlinkSync(join(root, 'default/workspace-files'), join(root, 'default/parent-link'))
    symlinkSync(join(root, 'default/workspace-files'), join(root, 'moonsay/target-parent'))
    const before = snapshot(config)
    for (const move of [
      { from: 'default/root-link', to: 'moonsay/new' },
      { from: 'default/parent-link/project', to: 'moonsay/new' },
      { from: 'default/workspace-files/project', to: 'moonsay/target-parent/new' },
    ]) expect(() => apply(config, { version: 1, files: [move] })).toThrow('符号链接路径')
    expect(snapshot(config)).toEqual(before)
  })
  test('rejects dangling target symlink and index temporary-file symlink', () => {
    const { config, root, home } = fixture()
    write(join(root, 'default/workspace-files/a.md'))
    symlinkSync(join(home, 'does-not-exist'), join(root, 'moonsay/dangling'))
    expect(() => apply(config, { version: 1, files: [{ from: 'default/workspace-files/a.md', to: 'moonsay/dangling' }] })).toThrow('符号链接')
    symlinkSync(join(home, 'outside'), join(config, 'agent-sessions.json.tmp'))
    const before = snapshot(config)
    expect(() => apply(config, { version: 1 })).toThrow('符号链接')
    expect(snapshot(config)).toEqual(before)
  })
  test('rejects overlapping move chains and manual moves of indexed workbenches', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/project/a.md'))
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, files: [
      { from: 'default/workspace-files/project', to: 'moonsay/workspace-files/project' },
      { from: 'default/workspace-files/project/a.md', to: 'moonsay/workspace-files/a.md' },
    ] })).toThrow('重叠')
    expect(() => apply(config, { version: 1, files: [{ from: `default/${ROOT_ID}`, to: 'moonsay/manual' }] })).toThrow('会话工作台')
    expect(snapshot(config)).toEqual(before)
  })
  test('case-equivalent protected workbenches cannot be moved, written into or removed as generic files', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/a.md'))
    const protectedPath = `default/${ROOT_ID.toUpperCase()}`
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, files: [{ from: protectedPath, to: 'moonsay/workspace-files/moved' }] })).toThrow('会话工作台')
    expect(() => apply(config, { version: 1, files: [{ from: 'default/workspace-files/a.md', to: `${protectedPath}/new.md` }] })).toThrow('会话工作台')
    expect(() => apply(config, { version: 1, removeEmptyDirs: [protectedPath] })).toThrow('会话工作台')
    expect(snapshot(config)).toEqual(before)
  })
  test('planned template sources cannot masquerade as already-completed file moves', () => {
    const { config, root } = fixture()
    write(join(config, 'default-skills/kept/SKILL.md'), 'template')
    write(join(root, 'moonsay/workspace-files/existing/SKILL.md'), 'existing')
    const before = snapshot(config)
    for (const from of ['new/skills', 'new/skills/kept', 'new/SKILLS/kept/SKILL.md', 'new/skills/kept/SKILL.md/child']) {
      expect(() => apply(config, { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
        files: [{ from, to: 'moonsay/workspace-files/existing' }] })).toThrow('默认 Skills 冲突')
      expect(snapshot(config)).toEqual(before)
    }
  })
  test('case-equivalent nonexistent destinations are rejected in full preflight', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/a.md'))
    write(join(root, 'default/workspace-files/b.md'))
    const before = snapshot(config)
    expect(() => apply(config, { version: 1, files: [
      { from: 'default/workspace-files/a.md', to: 'moonsay/workspace-files/New/A.md' },
      { from: 'default/workspace-files/b.md', to: 'moonsay/workspace-files/new/a.md' },
    ] })).toThrow('重叠')
    expect(snapshot(config)).toEqual(before)
  })
  test('moves files by rename, retains inode, backs up ALL three indexes and repeats idempotently', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/project/a.md'))
    const inode = statSync(join(root, 'default/workspace-files/project')).ino
    const original = Object.fromEntries(['agent-sessions.json', 'agent-workspaces.json', 'automations.json'].map(file => [file, readFileSync(join(config, file), 'utf8')]))
    const plan: WorkspaceReorgPlan = { version: 1, workspaces: [{ slug: 'new', name: 'New Workspace' }],
      sessions: [{ id: ROOT_ID, to: 'new' }], automations: [{ id: AUTO_ID, to: 'new' }],
      files: [{ from: 'default/workspace-files/project', to: 'new/workspace-files/project' }] }
    const first = apply(config, plan)
    expect(statSync(join(root, 'new-workspace/workspace-files/project')).ino).toBe(inode)
    expect(existsSync(join(root, 'default/workspace-files/project'))).toBe(false)
    for (const [file, raw] of Object.entries(original)) expect(readFileSync(join(first.backupDir!, file), 'utf8')).toBe(raw)
    expect(statSync(first.backupDir!).mode & 0o777).toBe(0o700)
    const currentIndexes = Object.fromEntries(Object.keys(original).map(file => [file, readFileSync(join(config, file), 'utf8')]))
    const second = apply(config, plan)
    expect(second.status).toBe('completed')
    expect(second.workspaces[0]!.workspace.id).toBe(first.workspaces[0]!.workspace.id)
    for (const [file, raw] of Object.entries(currentIndexes)) expect(readFileSync(join(config, file), 'utf8')).toBe(raw)
    expect(load(join(config, 'agent-workspaces.json')).workspaces.length).toBe(3)
  })
  test('nonempty directories are skipped; empty/.DS_Store-only directories are removed with metadata backup', () => {
    const { config, root } = fixture()
    mkdirSync(join(root, 'default/workspace-files/empty'), { recursive: true })
    write(join(root, 'default/workspace-files/ds/.DS_Store'), 'metadata')
    write(join(root, 'default/workspace-files/full/keep.md'), 'keep')
    const plan: WorkspaceReorgPlan = { version: 1, removeEmptyDirs: ['default/workspace-files/empty', 'default/workspace-files/ds', 'default/workspace-files/full'] }
    const result = apply(config, plan)
    expect(result.status).toBe('completed')
    expect(existsSync(join(root, 'default/workspace-files/empty'))).toBe(false)
    expect(existsSync(join(root, 'default/workspace-files/ds'))).toBe(false)
    expect(readFileSync(join(root, 'default/workspace-files/full/keep.md'), 'utf8')).toBe('keep')
    expect(readFileSync(join(result.backupDir!, 'removed-dir-metadata/default/workspace-files/ds/.DS_Store'), 'utf8')).toBe('metadata')
    expect(result.warnings).toHaveLength(1)
    expect(result.steps[2]!.status).toBe('skipped')
    expect(apply(config, plan).status).toBe('completed')
  })
  test('interruptions stop later actions, persist completed steps, and rerun safely from a partial session move', () => {
    const { config, root } = fixture()
    write(join(root, 'default/workspace-files/project/a.md'))
    const plan: WorkspaceReorgPlan = { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }],
      automations: [{ id: AUTO_ID, to: 'moonsay' }], files: [{ from: 'default/workspace-files/project', to: 'moonsay/workspace-files/project' }] }
    let failure: WorkspaceReorgExecutionError | undefined
    try { apply(config, plan, { beforeStep: step => { if (step.kind === 'automation') throw new Error('injected failure') } }) }
    catch (error) { failure = error as WorkspaceReorgExecutionError }
    expect(failure).toBeInstanceOf(WorkspaceReorgExecutionError)
    expect(failure!.result.status).toBe('failed')
    expect(failure!.result.steps.filter(step => step.status === 'completed').length).toBe(5)
    expect(load(join(failure!.result.backupDir!, 'result.json')).status).toBe('failed')
    expect(existsSync(join(root, 'default/workspace-files/project/a.md'))).toBe(true)
    expect(load(join(config, 'automations.json')).automations[0].workspaceId).toBe('ws-default')
    expect(apply(config, plan).status).toBe('completed')
    expect(existsSync(join(root, 'moonsay/workspace-files/project/a.md'))).toBe(true)
    expect(existsSync(join(config, '.workspace-reorg.lock'))).toBe(false)
  })
  test('resumes the rename-before-index crash gap without deleting destination workbench', () => {
    const { config, root } = fixture()
    const plan: WorkspaceReorgPlan = { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] }
    expect(() => apply(config, plan, { beforeStep: step => {
      if (step.kind === 'session' && step.subject === ROOT_ID) {
        renameSync(join(root, step.from!), join(root, step.to!))
        throw new Error('simulated crash after rename')
      }
    } })).toThrow('simulated crash')
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-default')
    expect(apply(config, plan).status).toBe('completed')
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-moon')
    expect(readFileSync(join(root, 'moonsay', ROOT_ID, 'note.md'), 'utf8')).toBe(ROOT_ID)
  })
  test('three attempts retain earlier rename evidence when a later attempt stops before the session', () => {
    const { config, root } = fixture()
    const plan: WorkspaceReorgPlan = { version: 1, renameWorkspaces: [{ slug: 'default', name: 'Default Renamed' }],
      sessions: [{ id: ROOT_ID, to: 'moonsay' }] }
    expect(() => apply(config, plan, { beforeStep: step => {
      if (step.kind === 'session' && step.subject === ROOT_ID) {
        renameSync(join(root, step.from!), join(root, step.to!))
        throw new Error('first rename gap')
      }
    } })).toThrow('first rename gap')
    expect(() => apply(config, plan, { beforeStep: step => {
      if (step.kind === 'rename-workspace') throw new Error('second failure before session')
    } })).toThrow('second failure')
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-default')
    expect(apply(config, plan).status).toBe('completed')
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-moon')
    expect(readFileSync(join(root, 'moonsay', ROOT_ID, 'note.md'), 'utf8')).toBe(ROOT_ID)
  })
  test('resumes target mkdir before index when source workspace was absent', () => {
    const { config, root } = fixture()
    const data = load(join(config, 'agent-sessions.json'))
    delete data.sessions.find((item: any) => item.id === LAST_ID).workspaceId
    writeJson(join(config, 'agent-sessions.json'), data)
    const plan: WorkspaceReorgPlan = { version: 1, sessions: [{ id: LAST_ID, to: 'moonsay' }] }
    expect(() => apply(config, plan, { beforeStep: step => {
      mkdirSync(join(root, step.to!), { recursive: true })
      throw new Error('mkdir gap')
    } })).toThrow('mkdir gap')
    expect(apply(config, plan).status).toBe('completed')
    expect(meta(config, LAST_ID).workspaceId).toBe('ws-moon')
  })
  test('resumes partial creation using recorded actual slug/ID and rejects unrelated orphan roots', () => {
    const { config, root } = fixture()
    write(join(config, 'default-skills/kept/SKILL.md'), 'template')
    const plan: WorkspaceReorgPlan = { version: 1, workspaces: [{ slug: 'alias', name: 'New Workspace' }], sessions: [{ id: ROOT_ID, to: 'alias' }] }
    let previousId = ''
    try { apply(config, plan, { beforeStep: step => {
      if (step.kind === 'create-workspace') {
        previousId = step.subject!
        write(join(root, step.to!, 'skills/kept/SKILL.md'), 'template')
        throw new Error('partial create')
      }
    } }) } catch { /* expected */ }
    const resumed = apply(config, plan)
    expect(resumed.workspaces[0]!.workspace.id).toBe(previousId)
    expect(meta(config, ROOT_ID).workspaceId).toBe(previousId)
    mkdirSync(join(root, 'orphan-workspace'))
    expect(() => apply(config, { version: 1, workspaces: [{ slug: 'orphan-alias', name: 'Orphan Workspace' }] })).toThrow('拒绝接管')
  })
  test('root replacement by a symlink during execution fails before moving outside data', () => {
    const { config, root, home } = fixture()
    write(join(root, 'default/workspace-files/a.md'), 'inside')
    mkdirSync(join(home, 'outside'))
    expect(() => apply(config, { version: 1, files: [{ from: 'default/workspace-files/a.md', to: 'moonsay/workspace-files/a.md' }] }, { beforeStep: () => {
      renameSync(root, `${root}-preserved`)
      symlinkSync(join(home, 'outside'), root)
    } })).toThrow('根目录已改变')
    expect(readdirSync(join(home, 'outside'))).toEqual([])
    expect(readFileSync(join(`${root}-preserved`, 'default/workspace-files/a.md'), 'utf8')).toBe('inside')
  })
  test('a merely planned creation cannot authorize adoption of an unrelated directory', () => {
    const { config, root } = fixture()
    const plan: WorkspaceReorgPlan = { version: 1, workspaces: [
      { slug: 'first', name: 'First Workspace' }, { slug: 'second', name: 'Second Workspace' },
    ] }
    expect(() => apply(config, plan, { beforeStep: () => { throw new Error('stop before first creation') } })).toThrow('stop before first')
    write(join(root, 'second-workspace/unrelated.md'), 'do not adopt')
    const before = snapshot(config)
    expect(() => apply(config, plan)).toThrow('无已开始的创建日志')
    expect(snapshot(config)).toEqual(before)
    expect(load(join(config, 'agent-workspaces.json')).workspaces).toEqual(workspaces)
    expect(existsSync(join(root, 'first-workspace'))).toBe(false)
  })
  test.each(['agent-workspaces.json', 'feishu-bindings-fixture.json'])('parsed data and expected snapshot share the SAME read for %s', file => {
    const { config, root } = fixture()
    if (file.startsWith('feishu')) writeJson(join(config, file), [{ sessionId: ROOT_ID, workspaceId: 'ws-default', chatId: 'fixture' }])
    const plan: WorkspaceReorgPlan = file.startsWith('feishu') ? { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] }
      : { version: 1, renameWorkspaces: [{ slug: 'default', name: 'Default Renamed' }] }
    const script = `
      import { mock } from 'bun:test';
      import * as fs from 'node:fs';
      const read = fs.readFileSync, write = fs.writeFileSync;
      const target = fs.realpathSync(${JSON.stringify(join(config, file))});
      let injected = false;
      mock.module('node:fs', () => ({...fs, readFileSync(path, ...args) {
        const raw = read(path, ...args);
        if (!injected && String(path) === target) {
          injected = true;
          const data = JSON.parse(String(raw));
          if (Array.isArray(data)) data.push({sessionId: ${JSON.stringify(FORK_ID)}, workspaceId: 'ws-default', marker: 'external-new'});
          else data.workspaces.push({id: 'ws-external-new', slug: 'external-new', name: 'External New', createdAt: 1, updatedAt: 2});
          write(path, JSON.stringify(data));
        }
        return raw;
      }}));
      const {runWorkspaceReorg} = await import(${JSON.stringify(join(import.meta.dir, 'personal-workspace-reorg.ts'))});
      let guarded = false;
      try { runWorkspaceReorg(${JSON.stringify(plan)}, {configDir: ${JSON.stringify(config)}, apply: true, skipRunningCheck: true}); }
      catch (error) { guarded = error.message.includes('预检期间索引被外部修改'); }
      if (!injected || !guarded) throw new Error('same-read race guard did not fire');
      console.log('GUARDED');
    `
    const result = Bun.spawnSync([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString().slice(-2500))
    expect(result.stdout.toString()).toContain('GUARDED')
    expect(readFileSync(join(config, file), 'utf8')).toContain('external-new')
    expect(existsSync(join(config, 'backups'))).toBe(false)
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-default')
    expect(existsSync(join(root, 'default', ROOT_ID, 'note.md'))).toBe(true)
    expect(existsSync(join(root, 'moonsay', ROOT_ID))).toBe(false)
  })
  test('external index mutation stops immediately instead of overwriting another writer', () => {
    const { config } = fixture()
    expect(() => apply(config, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] }, { beforeStep: () => {
      const current = load(join(config, 'agent-sessions.json'))
      current.external = 'new value'
      writeJson(join(config, 'agent-sessions.json'), current)
    } })).toThrow('被外部修改')
    expect(load(join(config, 'agent-sessions.json')).external).toBe('new value')
    expect(meta(config, CHILD_ID).workspaceId).toBe('ws-default')
  })
})

describe('offline CLI', () => {
  function cli(args: string[]) {
    return Bun.spawnSync([process.execPath, join(import.meta.dir, '../../../../../scripts/personal/workspace-reorg.ts'), ...args], { stdout: 'pipe', stderr: 'pipe' })
  }
  test('defaults to zero-write dry-run; --apply only affects explicit temporary config', () => {
    const { config, home } = fixture()
    const planPath = join(home, 'plan.json')
    writeJson(planPath, { version: 1, sessions: [{ id: ROOT_ID, to: 'moonsay' }] })
    const before = snapshot(config)
    const dry = cli(['--plan', planPath, '--config-dir', config])
    expect(dry.exitCode).toBe(0)
    expect(dry.stdout.toString()).toContain('DRY-RUN planned: 3 步')
    expect(snapshot(config)).toEqual(before)
    const applied = cli(['--plan', planPath, '--config-dir', config, '--apply', '--skip-running-check'])
    expect(applied.exitCode).toBe(0)
    expect(applied.stdout.toString()).toContain('APPLY completed: 3 步')
    expect(meta(config, ROOT_ID).workspaceId).toBe('ws-moon')
  })
  test('invalid arguments and malformed JSON fail without echoing file contents or writing config', () => {
    const { config, home } = fixture()
    const planPath = join(home, 'invalid.json')
    write(planPath, 'private-plan-text-not-json')
    const before = snapshot(config)
    const invalid = cli(['--plan', planPath, '--config-dir', config])
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr.toString()).not.toContain('private-plan-text')
    expect(cli(['--plan', planPath, '--apply', '--dry-run']).exitCode).toBe(1)
    expect(cli(['--apply']).exitCode).toBe(1)
    expect(cli(['--unknown']).exitCode).toBe(1)
    expect(snapshot(config)).toEqual(before)
  })
})
