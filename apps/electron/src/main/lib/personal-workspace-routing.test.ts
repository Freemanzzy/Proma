import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkspaceDirectory, buildWorkspaceRoutingPrompt, hasPersistedFeishuOrigin, resolveWorkspaceRoutingSettings, readWorkspaceMemoryFile, proposeWorkspaceMove, suggestionInapplicable, resolveRoutingSnapshot, resolveRoutingTarget, WORKSPACE_MEMORY_MAX_BYTES, type RoutingWorkspace } from './personal-workspace-routing'
import { readRoutingState, writeRoutingState } from './personal-workspace-routing-state'
import { buildPersonalWorkspaceRoutingTools, type PersonalRoutingToolActions } from './adapters/personal-workspace-routing-tools'

const folders: string[] = []
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'proma-routing-'))); folders.push(root)
  const workspace = join(root, 'moon'); const project = join(workspace, 'workspace-files')
  mkdirSync(join(workspace, 'memory'), { recursive: true }); mkdirSync(join(project, '.context'), { recursive: true })
  writeFileSync(join(workspace, 'memory', 'MEMORY.md'), 'Moon index')
  writeFileSync(join(workspace, 'memory', 'geo.md'), 'GEO detail')
  writeFileSync(join(project, '.context', 'INDEX.md'), 'Context index')
  return { root, workspace, project, workspacesRoot: root, currentWorkspaceId: 'default', workspaces: [{ id: 'default', slug: 'default', name: 'Default' }, { id: 'moon', slug: 'moon', name: 'Moon' }] }
}
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }) })
const workspaces: RoutingWorkspace[] = [
  { id: 'default', slug: 'default', name: 'Default' },
  { id: 'z', slug: 'zebra', name: 'Zebra', externalAccess: 'read-only' },
  { id: 'confined', slug: 'client', name: 'Private client', externalAccess: 'confined' },
  { id: 'moon', slug: 'moonsay', name: 'MoonSay', externalAccess: 'read-write' },
  { id: 'special', slug: 'special', name: 'Unknown mode', externalAccess: 'future-special' },
]
const settings = resolveWorkspaceRoutingSettings({ enabled: true, workspaces: { moonsay: { description: 'Brand GEO', aliases: ['Moon', 'Moon', 'GABA'] } } })

describe('personal workspace routing catalog/cache', () => {
  test('disabled by default; invalid types never enable; sanitize only own configuration', () => {
    expect(resolveWorkspaceRoutingSettings(undefined).enabled).toBe(false)
    expect(resolveWorkspaceRoutingSettings({ enabled: 'true' }).enabled).toBe(false)
    const v = resolveWorkspaceRoutingSettings({ enabled: true, workspaces: { '../x': { description: 'bad' }, bad: null, normal: { description: 'one\ntwo', aliases: [2, '', 'a', 'a'] } } })
    expect(Object.keys(v.workspaces)).toEqual(['normal'])
    expect(v.workspaces.normal).toEqual({ description: 'one two', aliases: ['a'] })
  })
  test('deterministic slug sort; exclude current/confined/unknown; no description fallback is just name', () => {
    const directory = buildWorkspaceDirectory(settings, workspaces, 'default')
    expect(directory).toEqual([{ slug: 'moonsay', name: 'MoonSay', description: 'Brand GEO', aliases: ['GABA', 'Moon'] }, { slug: 'zebra', name: 'Zebra' }])
    expect(buildWorkspaceDirectory(settings, [...workspaces].reverse().map(w => ({ ...w, updatedAt: Math.random() })), 'default')).toEqual(directory)
    expect(buildWorkspaceRoutingPrompt(directory)).toBe(buildWorkspaceRoutingPrompt(buildWorkspaceDirectory(settings, [...workspaces].reverse(), 'default')))
    expect(buildWorkspaceRoutingPrompt(directory)).toContain('workspace_memory')
    expect(buildWorkspaceRoutingPrompt(directory)).toContain('suggest_workspace_move')
    expect(buildWorkspaceRoutingPrompt(directory)).not.toContain('Private client')
  })
  test('disabled, confined, unknown current workspace never inject a directory', () => {
    for (const id of ['confined', 'special', 'missing']) expect(buildWorkspaceRoutingPrompt(buildWorkspaceDirectory(settings, workspaces, id))).toBe('')
    expect(buildWorkspaceRoutingPrompt(buildWorkspaceDirectory({ ...settings, enabled: false }, workspaces, 'default'))).toBe('')
  })
  test('snapshot survives changed order, description, new workspaces and routine turns; move resets only directory', () => {
    const first = resolveRoutingSnapshot(undefined, settings, workspaces, 'default')
    const changed = { ...settings, workspaces: { moonsay: { description: 'Changed' } } }
    expect(resolveRoutingSnapshot(first, changed, [...workspaces, { id: 'new', slug: 'new', name: 'New' }], 'default')).toBe(first)
    const dismissed = { ...first, suggestion: { workspace: 'moonsay', reason: 'topic', status: 'dismissed' as const } }
    const moved = resolveRoutingSnapshot(dismissed, changed, workspaces, 'moon')
    expect(moved.directory.map(w => w.slug)).toEqual(['default', 'zebra'])
    expect(moved.suggestion).toEqual(dismissed.suggestion)
  })
  test('stale snapshot never authorizes confined/deleted/current/unknown targets', () => {
    const directory = buildWorkspaceDirectory(settings, workspaces, 'default')
    expect(resolveRoutingTarget(workspaces, directory, 'default', 'zebra').id).toBe('z')
    expect(() => resolveRoutingTarget(workspaces, directory, 'default', 'client')).toThrow('目标不在')
    expect(() => resolveRoutingTarget(workspaces, directory, 'default', '../client')).toThrow('目标不在')
    expect(() => resolveRoutingTarget(workspaces.filter(w => w.id !== 'moon'), directory, 'default', 'moonsay')).toThrow('目标不在')
    expect(() => resolveRoutingTarget(workspaces.map(w => w.id === 'moon' ? { ...w, externalAccess: 'confined' } : w), directory, 'default', 'moonsay')).toThrow('目标不在')
    expect(() => resolveRoutingTarget(workspaces, directory, 'moon', 'moonsay')).toThrow('目标不在')
  })
})

describe('workspace_memory read policy', () => {
  test('default index, named topic and context-index are readable', async () => {
    const roots = fixture()
    expect(await readWorkspaceMemoryFile(roots)).toBe('Moon index')
    expect(await readWorkspaceMemoryFile(roots, 'geo.md')).toBe('GEO detail')
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Context index')
  })
  test('reject traversal, absolute paths, Windows paths, nested files and non-Markdown', async () => {
    const roots = fixture()
    for (const file of ['../MEMORY.md', '/etc/passwd', 'C:\\tmp\\a.md', 'nested/a.md', 'a\\b.md', 'a.txt', 'a..md', '.', 'x\u0000.md', '']) await expect(readWorkspaceMemoryFile(roots, file)).rejects.toThrow('file 只能')
  })
  test('reject leaf, memory-directory, context-directory and workspace-root symlink escape', async () => {
    const roots = fixture(); const outside = fixture()
    symlinkSync(join(outside.workspace, 'memory', 'geo.md'), join(roots.workspace, 'memory', 'escape.md'))
    await expect(readWorkspaceMemoryFile(roots, 'escape.md')).rejects.toThrow('符号链接越界')
    rmSync(join(roots.workspace, 'memory'), { recursive: true }); symlinkSync(join(outside.workspace, 'memory'), join(roots.workspace, 'memory'))
    await expect(readWorkspaceMemoryFile(roots)).rejects.toThrow('目录越界')
    rmSync(join(roots.project, '.context'), { recursive: true }); symlinkSync(join(outside.project, '.context'), join(roots.project, '.context'))
    await expect(readWorkspaceMemoryFile(roots, 'context-index')).rejects.toThrow('目录越界')
    const alias = join(roots.root, 'alias'); symlinkSync(outside.workspace, alias)
    await expect(readWorkspaceMemoryFile({ ...roots, workspace: alias })).rejects.toThrow('根目录不能是符号链接')
  })
  test('reject directories and missing files', async () => {
    const roots = fixture(); mkdirSync(join(roots.workspace, 'memory', 'dir.md'))
    await expect(readWorkspaceMemoryFile(roots, 'dir.md')).rejects.toThrow('不是普通文件')
    await expect(readWorkspaceMemoryFile(roots, 'missing.md')).rejects.toThrow()
  })
  test('named pipe with .md suffix is refused without waiting for a writer', async () => {
    const roots = fixture()
    const pipe = join(roots.workspace, 'memory', 'pipe.md')
    const command = Bun.spawnSync(['mkfifo', pipe])
    expect(command.exitCode).toBe(0)
    await expect(readWorkspaceMemoryFile(roots, 'pipe.md')).rejects.toThrow('不是普通文件')
  }, 1000)
  test('truncate oversized multibyte text with explicit notice and bounded output', async () => {
    const roots = fixture(); writeFileSync(join(roots.workspace, 'memory', 'large.md'), '汉字'.repeat(20000))
    const output = await readWorkspaceMemoryFile(roots, 'large.md')
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(WORKSPACE_MEMORY_MAX_BYTES)
    expect(output).toEndWith('[已截断：输出上限 24KB；请按需读取主题文件。]')
    expect(output).not.toContain('\ufffd')
    const exact = 'a'.repeat(WORKSPACE_MEMORY_MAX_BYTES)
    writeFileSync(join(roots.workspace, 'memory', 'exact.md'), exact)
    expect(await readWorkspaceMemoryFile(roots, 'exact.md')).toBe(exact)
  })
})

describe('workspace move state and Pi tool registration', () => {
  test('one pending suggestion; dismissed/accepted are final', () => {
    const first = proposeWorkspaceMove(undefined, 'moonsay', 'GEO belongs here')
    expect(first.suggestion).toEqual({ workspace: 'moonsay', reason: 'GEO belongs here', status: 'pending' })
    expect(proposeWorkspaceMove(first.suggestion, 'zebra', 'other').suggestion).toBe(first.suggestion)
    expect(proposeWorkspaceMove({ ...first.suggestion, status: 'dismissed' }, 'zebra', 'other').message).toBe('用户已选择留在当前工作区。')
    expect(proposeWorkspaceMove({ ...first.suggestion, status: 'accepted' }, 'zebra', 'other').message).toContain('不再重复提示')
    expect(() => proposeWorkspaceMove(undefined, 'moonsay', ' ')).toThrow('reason')
  })
  test('automation, sub-session and Feishu origin inapplicable; desktop mirrors eligible', () => {
    for (const meta of [{ parentSessionId: 'p' }, { sourceAutomationId: 'a' }, { sourceDelegationId: 'd' }]) expect(suggestionInapplicable(meta)).toBe(true)
    for (const trigger of ['automation', 'delegation', 'external']) expect(suggestionInapplicable({}, trigger)).toBe(true)
    expect(suggestionInapplicable({}, 'user', true)).toBe(true)
    expect(suggestionInapplicable({}, 'user', false)).toBe(false)
  })
  test('disabled/offline Feishu origin persists independently of active bridge; mirror is not origin', async () => {
    const { root } = fixture()
    writeFileSync(join(root, 'feishu-bindings-disabled-bot.json'), JSON.stringify([{ sessionId: 'feishu', source: 'feishu' }, { sessionId: 'mirror', source: 'session-mirror' }, { sessionId: 'legacy' }]))
    expect(await hasPersistedFeishuOrigin(root, 'feishu')).toBe(true)
    expect(await hasPersistedFeishuOrigin(root, 'legacy')).toBe(true)
    expect(await hasPersistedFeishuOrigin(root, 'mirror')).toBe(false)
    expect(await hasPersistedFeishuOrigin(root, 'other')).toBe(false)
    writeFileSync(join(root, 'feishu-bindings-disabled-bot.json'), '{')
    await expect(hasPersistedFeishuOrigin(root, 'other')).rejects.toThrow()
  })
  test('state roundtrip keeps snapshot and dismissed decision after restart; private permissions', () => {
    const { root } = fixture(); const state = { ...resolveRoutingSnapshot(undefined, settings, workspaces, 'default'), suggestion: { workspace: 'moonsay', reason: 'topic', status: 'dismissed' as const } }
    expect(readRoutingState(root, 'session-1')).toBeUndefined()
    writeRoutingState(root, 'session-1', state)
    expect(readRoutingState(root, 'session-1')).toEqual(state)
    expect(statSync(join(root, 'session-1.json')).mode & 0o777).toBe(0o600)
    expect(() => readRoutingState(root, '../session-1')).toThrow('无效的会话')
    writeFileSync(join(root, 'broken.json'), '{')
    expect(() => readRoutingState(root, 'broken')).toThrow()
    writeFileSync(join(root, 'oversize.json'), 'x'.repeat(128 * 1024 + 1))
    expect(() => readRoutingState(root, 'oversize')).toThrow('过大')
  })
  test('tool schemas/names exact; disabled/confined not registered; live revocation before execute', async () => {
    let enabled = true; const calls: string[] = []
    const actions: PersonalRoutingToolActions = { enabled: () => enabled, list: () => [{ slug: 'moonsay', name: 'MoonSay' }], read: async (workspace, file) => { calls.push(`${workspace}/${file}`); return 'memory body' }, suggest: async (request) => { calls.push(`${request.workspace}/${request.reason}`); return 'pending' } }
    const sdk = { defineTool: (v: unknown) => v } as any
    const tools = buildPersonalWorkspaceRoutingTools(sdk, actions)
    expect(tools.map(t => t.name)).toEqual(['workspace_memory', 'suggest_workspace_move'])
    expect((await tools[0]!.execute('t', { action: 'list' }, undefined, undefined, {} as any)).content).toEqual([{ type: 'text', text: '[{"slug":"moonsay","name":"MoonSay"}]' }])
    expect((await tools[0]!.execute('t', { action: 'read', workspace: 'moonsay' }, undefined, undefined, {} as any)).content).toEqual([{ type: 'text', text: 'memory body' }])
    await expect(tools[0]!.execute('t', { action: 'read' }, undefined, undefined, {} as any)).rejects.toThrow('需要目标')
    await tools[1]!.execute('t', { workspace: 'moonsay', reason: 'topic' }, undefined, undefined, {} as any)
    expect(calls).toEqual(['moonsay/undefined', 'moonsay/topic'])
    enabled = false
    expect(buildPersonalWorkspaceRoutingTools(sdk, actions)).toEqual([])
    await expect(tools[0]!.execute('t', { action: 'list' }, undefined, undefined, {} as any)).rejects.toThrow('不支持')
  })
})
