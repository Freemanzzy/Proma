/** Isolated service integration: all app identity/manager dependencies are synthetic. */
import { expect, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as os from 'node:os'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'proma-routing-service-')))
const config = join(home, '.routing-fixture')
mkdirSync(config)
const base = resolve(import.meta.dir, '..')
const session: any = { id: 's', workspaceId: 'default' }
const spaces: any[] = [
  { id: 'default', slug: 'default', name: 'Default' },
  { id: 'moon', slug: 'moon', name: 'Moon' },
  { id: 'client', slug: 'client', name: 'Client', externalAccess: 'confined' },
  { id: 'missing', slug: 'missing', name: 'Missing directory' },
]
let bindings: any[] = []
let createCount = 0
let createdMode: string | undefined
let breakSettings = false
let onCreate: (() => Promise<void>) | undefined
const creationInputs: unknown[] = []
const events: any[] = []
mock.module('node:os', () => ({ ...os, homedir: () => home }))
mock.module(join(base, 'config-paths.ts'), () => ({ getConfigDirName: () => '.routing-fixture' }))
mock.module(join(base, 'agent-session-manager.ts'), () => ({ getAgentSessionMeta: (id: string) => id === session.id ? session : undefined }))
mock.module(join(base, 'agent-workspace-manager.ts'), () => ({ getAgentWorkspace: (id: string) => spaces.find(w => w.id === id), listAgentWorkspaces: () => spaces,
  createAgentWorkspace: async (input: any) => {
    createCount++; creationInputs.push(input)
    const workspace = { id: `created-${createCount}`, slug: `actual-slug-${createCount}`, name: input.name, ...(createdMode ? { externalAccess: createdMode } : {}) }
    spaces.push(workspace)
    if (breakSettings) writeFileSync(join(config, 'personal-settings.json'), JSON.stringify({ workspaceRouting: { enabled: true, workspaces: [] } }))
    if (onCreate) await onCreate()
    await Promise.resolve()
    return workspace
  },
}))
mock.module(join(base, 'main-window-store.ts'), () => ({ getMainWindow: () => ({ webContents: { send: (...args: unknown[]) => events.push(args) } }) }))
mock.module(join(base, 'feishu-bridge-manager.ts'), () => ({ feishuBridgeManager: { listAllBindings: () => bindings } }))
const service = await import('../personal-workspace-routing-service')
const settingPath = join(config, 'personal-settings.json')
const configure = (description = 'Brand GEO') => writeFileSync(settingPath, JSON.stringify({ workspaceRouting: { enabled: true, workspaces: { moon: { description } } } }))
const statePath = join(config, 'personal-workspace-routing', 's.json')
try {
  expect(service.personalRoutingToolsEnabled('s')).toBe(false)
  expect(service.getPersonalWorkspaceRoutingPrompt('s')).toBe('')
  expect(existsSync(statePath)).toBe(false)
  configure()
  expect(service.personalRoutingToolsEnabled('s')).toBe(true)
  // workspace_memory list/read do not create persistent state or missing workspace directories.
  expect(service.getPersonalRoutingDirectory('s').map(w => w.slug)).toEqual(['missing', 'moon'])
  expect(existsSync(statePath)).toBe(false)
  await expect(service.personalReadWorkspaceMemory('s', 'missing')).rejects.toThrow()
  expect(existsSync(join(config, 'agent-workspaces', 'missing'))).toBe(false)
  const memory = join(config, 'agent-workspaces', 'moon', 'memory')
  mkdirSync(memory, { recursive: true }); writeFileSync(join(memory, 'MEMORY.md'), 'Memory body: user data only')
  expect(await service.personalReadWorkspaceMemory('s', 'moon')).toBe('Memory body: user data only')
  // Real service must pass the full live index, not its confined-filtered prompt directory.
  const managedProject = join(config, 'agent-workspaces', 'moon', 'workspace-files')
  const privateProject = join(config, 'agent-workspaces', 'client', 'workspace-files')
  mkdirSync(join(privateProject, '.context'), { recursive: true })
  writeFileSync(join(privateProject, '.context', 'INDEX.md'), 'PRIVATE CONTEXT')
  symlinkSync(privateProject, managedProject)
  await expect(service.personalReadWorkspaceMemory('s', 'moon', 'context-index')).rejects.toThrow('托管项目根')
  rmSync(managedProject)
  const localProject = join(home, 'ordinary-local-project')
  mkdirSync(join(localProject, '.context'), { recursive: true })
  writeFileSync(join(localProject, '.context', 'INDEX.md'), 'Local Context')
  spaces.find(w => w.id === 'moon')!.projectRootPath = localProject
  expect(await service.personalReadWorkspaceMemory('s', 'moon', 'context-index')).toBe('Local Context')
  spaces.find(w => w.id === 'client')!.projectRootPath = localProject
  await expect(service.personalReadWorkspaceMemory('s', 'moon', 'context-index')).rejects.toThrow('受限')
  delete spaces.find(w => w.id === 'moon')!.projectRootPath
  delete spaces.find(w => w.id === 'client')!.projectRootPath
  expect(existsSync(statePath)).toBe(false)
  const prompt = service.getPersonalWorkspaceRoutingPrompt('s')
  expect(prompt).toContain('Brand GEO')
  expect(prompt).not.toContain('Memory body')
  const initialState = readFileSync(statePath, 'utf8')
  configure('Changed description'); spaces.push({ id: 'new', slug: 'new', name: 'New' })
  expect(service.getPersonalWorkspaceRoutingPrompt('s')).toBe(prompt)
  expect(readFileSync(statePath, 'utf8')).toBe(initialState)
  await expect(service.personalReadWorkspaceMemory('s', 'client')).rejects.toThrow('目标不在')
  for (const [key, value] of [['sourceAutomationId', 'a'], ['parentSessionId', 'p']] as const) {
    session[key] = value
    expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'moon', reason: 'topic' })).toContain('不适用')
    expect(await service.getPersonalWorkspaceMove('s')).toBeNull()
    delete session[key]
  }
  bindings = [{ sessionId: 's', source: 'feishu' }]
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'moon', reason: 'topic' })).toContain('不适用')
  bindings = [{ sessionId: 's', source: 'session-mirror' }]
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'moon', reason: 'topic' }, 'external')).toContain('不适用')
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'moon', reason: 'topic' })).toContain('已显示')
  expect((await service.getPersonalWorkspaceMove('s'))?.targetWorkspaceId).toBe('moon')
  const pending = readFileSync(statePath, 'utf8')
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'new', reason: 'other topic' })).toContain('已有一条')
  expect(readFileSync(statePath, 'utf8')).toBe(pending)
  expect(events.filter(e => e[1]?.suggestion?.status === 'pending')).toHaveLength(1)
  const inFlightRead = service.getPersonalWorkspaceMove('s')
  await service.dismissPersonalWorkspaceMove('s')
  expect(await inFlightRead).toBeNull()
  expect(await service.getPersonalWorkspaceMove('s')).toBeNull()
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'moon', reason: 'again' })).toBe('用户已选择留在当前工作区。')
  expect(JSON.parse(readFileSync(statePath, 'utf8')).suggestion.status).toBe('dismissed')
  // A fresh service request reads the same persisted decision, not an in-memory flag.
  expect(await service.suggestPersonalWorkspaceMove('s', { workspace: 'client', reason: 'bad target after dismiss' })).toBe('用户已选择留在当前工作区。')
  session.workspaceId = 'client'
  expect(service.personalRoutingToolsEnabled('s')).toBe(false)
  expect(service.getPersonalWorkspaceRoutingPrompt('s')).toBe('')
  await expect(service.personalReadWorkspaceMemory('s', 'moon')).rejects.toThrow('不支持')
  session.workspaceId = 'default'
  // New session demonstrates accepted state after the original move API succeeds.
  session.id = 's2'
  await service.suggestPersonalWorkspaceMove('s2', { workspace: 'moon', reason: 'topic' })
  session.workspaceId = 'moon'
  service.personalWorkspaceMoved('s2', 'moon')
  expect(JSON.parse(readFileSync(join(config, 'personal-workspace-routing', 's2.json'), 'utf8')).suggestion.status).toBe('accepted')
  expect(await service.getPersonalWorkspaceMove('s2')).toBeNull()
  // Corrupt primary + stale enabled backup must not be recovered on confirmation or read-only paths.
  session.workspaceId = 'default'; session.id = 'strict-settings'
  configure()
  await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: 'Never Created', description: 'Ongoing' }, reason: 'ongoing' })
  const strictStatePath = join(config, 'personal-workspace-routing', `${session.id}.json`)
  const strictState = readFileSync(strictStatePath, 'utf8')
  const stale = JSON.stringify({ staleBackupOnly: true, workspaceRouting: { enabled: true } })
  const corrupt = '{"newer-unbacked-setting":'
  writeFileSync(settingPath + '.bak', stale)
  writeFileSync(settingPath, corrupt)
  const eventCountBefore = events.length
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('主文件')
  expect(createCount).toBe(0)
  expect(readFileSync(settingPath, 'utf8')).toBe(corrupt)
  // Read-only callers must not promote a leftover .tmp or fall back to the .bak either.
  writeFileSync(settingPath + '.tmp', stale)
  expect(service.personalRoutingToolsEnabled(session.id)).toBe(false)
  expect(service.getPersonalWorkspaceRoutingPrompt(session.id)).toBe('')
  expect(() => service.getPersonalRoutingDirectory(session.id)).toThrow('主文件')
  await expect(service.personalReadWorkspaceMemory(session.id, 'moon')).rejects.toThrow('主文件')
  await expect(service.suggestPersonalWorkspaceMove(session.id, { workspace: 'moon', reason: 'ongoing' })).rejects.toThrow('主文件')
  expect(await service.getPersonalWorkspaceMove(session.id)).toBeNull()
  await expect(service.dismissPersonalWorkspaceMove(session.id)).rejects.toThrow('主文件')
  expect(readFileSync(settingPath, 'utf8')).toBe(corrupt)
  expect(readFileSync(settingPath + '.bak', 'utf8')).toBe(stale)
  expect(readFileSync(settingPath + '.tmp', 'utf8')).toBe(stale)
  expect(readFileSync(strictStatePath, 'utf8')).toBe(strictState)
  expect(events.length).toBe(eventCountBefore)
  expect(createCount).toBe(0)
  rmSync(settingPath + '.bak'); rmSync(settingPath + '.tmp'); configure()
  // New-project path: validation/conflict must not consume the one suggestion slot.
  session.workspaceId = 'default'; session.id = 'new-project'
  configure()
  expect(await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: ' mOOn ', description: 'Existing brand' }, reason: 'ongoing' })).toContain('请使用已有工作区 moon')
  expect(await service.getPersonalWorkspaceMove(session.id)).toBeNull()
  expect(createCount).toBe(0)
  const request = { newWorkspace: { name: '  New Brand  ', description: '  Ongoing new brand  ', externalAccess: 'confined' }, reason: 'Named brand; user committed to ongoing work' }
  expect(await service.suggestPersonalWorkspaceMove(session.id, request)).toContain('已显示')
  const banner = await service.getPersonalWorkspaceMove(session.id)
  expect(banner?.newWorkspace).toEqual({ name: 'New Brand', description: 'Ongoing new brand' })
  expect(banner?.targetWorkspaceId).toBeUndefined()
  expect(createCount).toBe(0) // A model suggestion never creates a workspace.
  const defaultWorkspace = spaces.find(w => w.id === 'default')!
  defaultWorkspace.externalAccess = 'read-only'
  const [created, same] = await Promise.all([service.preparePersonalNewWorkspaceMove(session.id, () => false), service.preparePersonalNewWorkspaceMove(session.id, () => false)])
  expect(same.id).toBe(created.id)
  expect(createCount).toBe(1)
  expect(creationInputs[0]).toEqual({ name: 'New Brand' })
  expect(created.externalAccess).toBeUndefined()
  delete defaultWorkspace.externalAccess
  expect(JSON.parse(readFileSync(settingPath, 'utf8')).workspaceRouting.workspaces[created.slug]).toEqual({ description: 'Ongoing new brand' })
  expect(JSON.parse(readFileSync(join(config, 'personal-workspace-routing', `${session.id}.json`), 'utf8')).suggestion.createdWorkspace.id).toBe(created.id)
  expect((await service.preparePersonalNewWorkspaceMove(session.id, () => false)).id).toBe(created.id)
  expect(createCount).toBe(1)
  session.workspaceId = created.id
  expect(await service.getPersonalWorkspaceMove(session.id)).toBeNull() // No repeat even if accepted-state persistence had failed.
  service.personalWorkspaceMoved(session.id, created.id)
  session.workspaceId = 'default'
  expect(JSON.parse(readFileSync(join(config, 'personal-workspace-routing', `${session.id}.json`), 'utf8')).suggestion.status).toBe('accepted')
  // Failure after successful creation: keep it, preserve the pending reference, retry without duplicating.
  session.id = 'settings-failure'
  await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: 'Retry Brand', description: 'Long term' }, reason: 'ongoing' })
  breakSettings = true
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('已创建并保留')
  expect(createCount).toBe(2)
  const progress = JSON.parse(readFileSync(join(config, 'personal-workspace-routing', `${session.id}.json`), 'utf8'))
  expect(spaces.some(w => w.id === progress.suggestion.createdWorkspace.id)).toBe(true)
  expect(JSON.parse(readFileSync(settingPath, 'utf8')).workspaceRouting.workspaces).toEqual([])
  breakSettings = false; configure()
  expect((await service.preparePersonalNewWorkspaceMove(session.id, () => false)).id).toBe(progress.suggestion.createdWorkspace.id)
  expect(createCount).toBe(2)
  // Busy is checked before creating anything; confined source and a confined created target are refused.
  session.id = 'busy-new'
  await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: 'Busy Brand', description: 'Long term' }, reason: 'ongoing' })
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => true)).rejects.toThrow('等本轮结束')
  expect(createCount).toBe(2)
  session.workspaceId = 'client'
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('不支持')
  expect(createCount).toBe(2)
  session.workspaceId = 'default'
  createdMode = 'confined'
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('不是默认可写')
  expect(createCount).toBe(3)
  createdMode = undefined
  // Dismissal while creation is awaiting wins; the created workspace remains, no description/move follows.
  session.id = 'dismiss-new'
  await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: 'Dismiss Brand', description: 'Long term' }, reason: 'ongoing' })
  onCreate = () => service.dismissPersonalWorkspaceMove(session.id)
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('用户已关闭')
  onCreate = undefined
  expect(createCount).toBe(4)
  expect(await service.suggestPersonalWorkspaceMove(session.id, { newWorkspace: { name: 'Another', description: 'Long term' }, reason: 'ongoing' })).toBe('用户已选择留在当前工作区。')
  expect(await service.getPersonalWorkspaceMove(session.id)).toBeNull()
  await expect(service.preparePersonalNewWorkspaceMove(session.id, () => false)).rejects.toThrow('没有待用户确认')
  expect(createCount).toBe(4)
  // Frozen instructions, including conservative new-project rules, survive later requests.
  session.id = 'frozen-instructions'
  const frozen = service.getPersonalWorkspaceRoutingPrompt(session.id)
  expect(frozen).toContain('一次性问答、通用知识或拿不准')
  const frozenPath = join(config, 'personal-workspace-routing', `${session.id}.json`)
  const frozenState = JSON.parse(readFileSync(frozenPath, 'utf8'))
  frozenState.instructions = 'Frozen instruction fixture'
  writeFileSync(frozenPath, JSON.stringify(frozenState))
  expect(service.getPersonalWorkspaceRoutingPrompt(session.id)).toContain('Frozen instruction fixture')
  expect(service.getPersonalWorkspaceRoutingPrompt(session.id)).not.toContain('一次性问答、通用知识或拿不准')
  console.log('ROUTING_SERVICE_INTEGRATION_OK')
} finally { mock.restore(); rmSync(home, { recursive: true, force: true }) }
