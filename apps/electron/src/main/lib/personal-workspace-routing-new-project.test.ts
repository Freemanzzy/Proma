import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeWorkspaceMoveRequest, findWorkspaceNameConflict, workspaceNameConflictMessage, proposeWorkspaceMove, resolveRoutingSnapshot, resolveWorkspaceRoutingSettings, buildWorkspaceRoutingPrompt, WORKSPACE_ROUTING_INSTRUCTIONS, type RoutingState, type WorkspaceMoveRequest } from './personal-workspace-routing'
import { saveRoutingWorkspaceDescription } from './personal-workspace-routing-settings'
import { readRoutingState, writeRoutingState } from './personal-workspace-routing-state'
import { buildPersonalWorkspaceRoutingTools } from './adapters/personal-workspace-routing-tools'

const paths: string[] = []
function folder() { const path = mkdtempSync(join(tmpdir(), 'proma-new-project-')); paths.push(path); return path }
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }) })
const reason = 'A named brand with an ongoing commitment'

describe('new workspace proposal validation and frozen instructions', () => {
  test('workspace and newWorkspace are structurally exclusive, including empty/null target values', () => {
    const invalid = [{ reason }, { workspace: 'moon', newWorkspace: { name: 'Other', description: 'Ongoing' }, reason }, { workspace: '', newWorkspace: { name: 'Other', description: 'Ongoing' }, reason }, { workspace: null, newWorkspace: null, reason }]
    for (const request of invalid) expect(() => normalizeWorkspaceMoveRequest(request as WorkspaceMoveRequest)).toThrow('二选一')
    expect(normalizeWorkspaceMoveRequest({ workspace: 'moon', reason })).toEqual({ workspace: 'moon', reason })
    expect(() => normalizeWorkspaceMoveRequest({ workspace: '', reason })).toThrow('有效')
  })
  test('trim names/descriptions, enforce codepoint length and reject control text; discard mode/root fields', () => {
    expect(normalizeWorkspaceMoveRequest({ newWorkspace: { name: '  Named Brand  ', description: ' Long-term work ', externalAccess: 'confined', projectRootPath: '/untrusted' } as any, reason })).toEqual({ newWorkspace: { name: 'Named Brand', description: 'Long-term work' }, reason })
    for (const name of ['', '  ', 'x'.repeat(41), 'two\nlines']) expect(() => normalizeWorkspaceMoveRequest({ newWorkspace: { name, description: 'Valid' }, reason })).toThrow('名称')
    for (const description of ['', '  ', 'x'.repeat(121), 'two\nlines']) expect(() => normalizeWorkspaceMoveRequest({ newWorkspace: { name: 'Valid', description }, reason })).toThrow('描述')
    expect(normalizeWorkspaceMoveRequest({ newWorkspace: { name: '月'.repeat(40), description: '长'.repeat(120) }, reason }).newWorkspace?.name).toHaveLength(40)
  })
  test('case-insensitive/trimmed existing name conflict returns existing slug without a new banner; confined does not leak slug', () => {
    const spaces = [{ id: 'moon', slug: 'moon', name: 'MoonSay' }, { id: 'client', slug: 'secret-client-slug', name: 'Client', externalAccess: 'confined' }]
    expect(findWorkspaceNameConflict(spaces, '  mOOnSay ')?.id).toBe('moon')
    expect(workspaceNameConflictMessage(findWorkspaceNameConflict(spaces, 'moonsay')!)).toContain('请使用已有工作区 moon')
    expect(workspaceNameConflictMessage(findWorkspaceNameConflict(spaces, 'client')!)).not.toContain('secret-client-slug')
    expect(findWorkspaceNameConflict(spaces, 'Different')).toBeUndefined()
  })
  test('new suggestion remains one-shot: pending not replaced and dismissed/accepted are final across target variants', () => {
    const first = proposeWorkspaceMove(undefined, { newWorkspace: { name: 'New', description: 'Ongoing' } }, reason)
    expect(first.suggestion).toEqual({ newWorkspace: { name: 'New', description: 'Ongoing' }, reason, status: 'pending' })
    expect(proposeWorkspaceMove(first.suggestion, 'moon', 'Other').suggestion).toBe(first.suggestion)
    expect(proposeWorkspaceMove({ ...first.suggestion, status: 'dismissed' }, { newWorkspace: { name: 'Another', description: 'Ongoing' } }, reason).message).toBe('用户已选择留在当前工作区。')
    expect(proposeWorkspaceMove({ ...first.suggestion, status: 'accepted' }, 'moon', reason).message).toContain('不再重复提示')
  })
  test('conservative instruction text is saved once, including when there are no other workspaces', () => {
    const settings = resolveWorkspaceRoutingSettings({ enabled: true })
    const spaces = [{ id: 'default', slug: 'default', name: 'Default' }]
    const first = resolveRoutingSnapshot(undefined, settings, spaces, 'default')
    expect(first.instructions).toBe(WORKSPACE_ROUTING_INSTRUCTIONS)
    const prompt = buildWorkspaceRoutingPrompt(first.directory, first.instructions, true)
    expect(prompt).toContain('明确的客户/品牌/项目名')
    expect(prompt).toContain('明确表示会持续推进')
    expect(prompt).toContain('一次性问答、通用知识或拿不准时都留在当前工作区')
    const frozen = { ...first, instructions: 'Frozen from an earlier run' }
    expect(resolveRoutingSnapshot(frozen, settings, spaces, 'default')).toBe(frozen)
    expect(buildWorkspaceRoutingPrompt([], frozen.instructions, true)).toContain('Frozen from an earlier run')
  })
  test('legacy snapshots adopt instructions once without changing the stored directory or terminal decision', () => {
    const old: RoutingState = { version: 1, workspaceId: 'default', directory: [{ slug: 'old', name: 'Old' }], suggestion: { workspace: 'old', reason, status: 'dismissed' } }
    const settings = resolveWorkspaceRoutingSettings({ enabled: true })
    const next = resolveRoutingSnapshot(old, settings, [], 'default')
    expect(next.directory).toBe(old.directory)
    expect(next.suggestion).toBe(old.suggestion)
    expect(next.instructions).toBe(WORKSPACE_ROUTING_INSTRUCTIONS)
    expect(resolveRoutingSnapshot(next, settings, [], 'default')).toBe(next)
  })
  test('new/partially-created state roundtrip preserves actual slug and terminal decision; malformed XOR rejected', () => {
    const path = folder()
    const state: RoutingState = { version: 1, workspaceId: 'default', directory: [], instructions: WORKSPACE_ROUTING_INSTRUCTIONS, suggestion: { newWorkspace: { name: 'New', description: 'Ongoing' }, createdWorkspace: { id: 'id', slug: 'actual-slug', name: 'New' }, reason, status: 'dismissed' } }
    writeRoutingState(path, 'session', state)
    expect(readRoutingState(path, 'session')).toEqual(state)
    writeFileSync(join(path, 'bad.json'), JSON.stringify({ ...state, suggestion: { ...state.suggestion, workspace: 'moon' } }))
    expect(() => readRoutingState(path, 'bad')).toThrow('二选一')
  })
  test('tool schema allows exactly-one validation locally without top-level oneOf; no action on invalid input', async () => {
    const seen: WorkspaceMoveRequest[] = []
    const tools = buildPersonalWorkspaceRoutingTools({ defineTool: (value: unknown) => value } as any, { enabled: () => true, list: () => [], read: async () => '', suggest: async request => { seen.push(request); return 'pending' } })
    const tool = tools.find(t => t.name === 'suggest_workspace_move')!
    expect(tool.parameters).not.toHaveProperty('oneOf')
    expect((tool.parameters as any).required).toEqual(['reason'])
    for (const params of [{ reason }, { workspace: 'moon', newWorkspace: { name: 'New', description: 'Ongoing' }, reason }]) await expect(tool.execute('t', params, undefined, undefined, {} as any)).rejects.toThrow('二选一')
    expect(seen).toHaveLength(0)
    await tool.execute('t', { newWorkspace: { name: ' New ', description: ' Ongoing ', externalAccess: 'confined' }, reason }, undefined, undefined, {} as any)
    expect(seen).toEqual([{ newWorkspace: { name: 'New', description: 'Ongoing' }, reason }])
  })
  test('existing move JSDoc belongs to moveSessionToWorkspace, not the added authorization helper', () => {
    const source = readFileSync(join(import.meta.dir, 'agent-session-manager.ts'), 'utf8')
    expect(source.indexOf('export function getAgentSessionMoveWorkspaceIds')).toBeLessThan(source.indexOf(' * 迁移 Agent 会话到另一个工作区'))
    expect(source).toMatch(/JSONL 消息文件保持原位（全局目录）\n \*\/\s*export function moveSessionToWorkspace/)
  })
})

describe('confirmed new-workspace description settings write', () => {
  test('write actual slug atomically while preserving unrelated settings, aliases and routing fields', () => {
    const path = join(folder(), 'personal-settings.json')
    const raw = { delegationAutoWake: false, anotherFeature: { threshold: 17 }, workspaceRouting: { enabled: true, extra: 'keep', workspaces: { moon: { description: 'Moon', aliases: ['MoonSay'] }, 'actual-slug': { aliases: ['Alias'] } } } }
    writeFileSync(path, JSON.stringify(raw))
    saveRoutingWorkspaceDescription(path, 'actual-slug', '  Long-term brand  ')
    const actual = JSON.parse(readFileSync(path, 'utf8'))
    expect(actual).toEqual({ ...raw, workspaceRouting: { ...raw.workspaceRouting, workspaces: { ...raw.workspaceRouting.workspaces, 'actual-slug': { aliases: ['Alias'], description: 'Long-term brand' } } } })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
  test('default missing workspaces map is supported; prototype-like slug is an own key', () => {
    const path = join(folder(), 'personal-settings.json')
    writeFileSync(path, JSON.stringify({ workspaceRouting: { enabled: true }, keep: 1 }))
    saveRoutingWorkspaceDescription(path, 'constructor', 'Valid description')
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    expect(Object.hasOwn(raw.workspaceRouting.workspaces, 'constructor')).toBe(true)
    expect(raw.workspaceRouting.workspaces.constructor).toEqual({ description: 'Valid description' })
    expect(raw.keep).toBe(1)
  })
  test('malformed/disabled settings never get overwritten; no silent fallback to an older file', () => {
    const path = join(folder(), 'personal-settings.json')
    for (const raw of ['{', 'null', '[]', '{"workspaceRouting":{"enabled":false}}', '{"workspaceRouting":{"enabled":true,"workspaces":[]}}', '{"workspaceRouting":{"enabled":true,"workspaces":{"moon":2}}}']) {
      writeFileSync(path, raw)
      expect(() => saveRoutingWorkspaceDescription(path, 'moon', 'Valid')).toThrow()
      expect(readFileSync(path, 'utf8')).toBe(raw)
    }
  })
  test('invalid slug or oversized description rejected before settings write', () => {
    const path = join(folder(), 'personal-settings.json')
    const raw = '{"workspaceRouting":{"enabled":true}}'
    writeFileSync(path, raw)
    expect(() => saveRoutingWorkspaceDescription(path, '../escape', 'Valid')).toThrow('slug')
    expect(() => saveRoutingWorkspaceDescription(path, 'actual', 'x'.repeat(121))).toThrow('描述')
    expect(readFileSync(path, 'utf8')).toBe(raw)
  })
})
