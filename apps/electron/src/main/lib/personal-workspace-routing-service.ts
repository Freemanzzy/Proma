import type { AgentWorkspace } from '@proma/shared'
import { saveRoutingWorkspaceDescription } from './personal-workspace-routing-settings'
import { readRoutingState, writeRoutingState } from './personal-workspace-routing-state'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { getConfigDirName } from './config-paths'
import { getAgentSessionMeta } from './agent-session-manager'
import { getAgentWorkspace, listAgentWorkspaces, createAgentWorkspace } from './agent-workspace-manager'
import { readJsonFileSafe } from './safe-file'
import { getMainWindow } from './main-window-store'
import { resolveRoutingSnapshot, resolveRoutingTarget, normalizeWorkspaceMoveRequest, findWorkspaceNameConflict, workspaceNameConflictMessage, hasPersistedFeishuOrigin, buildWorkspaceRoutingPrompt, proposeWorkspaceMove, readWorkspaceMemoryFile, resolveWorkspaceRoutingSettings, routingWorkspaceAllowed, suggestionInapplicable, type RoutingState, type WorkspaceMoveBanner, type WorkspaceMoveRequest } from './personal-workspace-routing'

import { PERSONAL_ROUTING_CHANNELS } from '../../types/personal-workspace-routing'

const configRoot = () => join(homedir(), getConfigDirName())

function settings() {
  return resolveWorkspaceRoutingSettings(readJsonFileSafe<{ workspaceRouting?: unknown }>(join(configRoot(), 'personal-settings.json'))?.workspaceRouting)
}
function readState(sessionId: string): RoutingState | undefined { return readRoutingState(join(configRoot(), 'personal-workspace-routing'), sessionId) }
function writeState(sessionId: string, state: RoutingState): void { writeRoutingState(join(configRoot(), 'personal-workspace-routing'), sessionId, state) }
function context(sessionId: string) {
  const session = getAgentSessionMeta(sessionId)
  const workspace = session?.workspaceId ? getAgentWorkspace(session.workspaceId) : undefined
  if (!session || !workspace || !settings().enabled || !routingWorkspaceAllowed(workspace)) throw new Error('当前会话不支持跨工作区路由。')
  return { session, workspace }
}
/** Freeze on first enabled run (also survives app restart). Live access is always rechecked. */
export function getPersonalRoutingDirectory(sessionId: string, persist = false) {
  const { session, workspace } = context(sessionId)
  const previous = readState(sessionId)
  const state = resolveRoutingSnapshot(previous, settings(), listAgentWorkspaces(), workspace.id)
  if (state !== previous && persist) writeState(sessionId, state)
  const live = listAgentWorkspaces()
  return state.directory.filter(entry => live.some(w => w.slug === entry.slug && w.id !== session.workspaceId && routingWorkspaceAllowed(w)))
}
export function getPersonalWorkspaceRoutingPrompt(sessionId: string): string {
  try { const directory = getPersonalRoutingDirectory(sessionId, true); return buildWorkspaceRoutingPrompt(directory, readState(sessionId)?.instructions, true) } catch { return '' }
}
export function personalRoutingToolsEnabled(sessionId: string): boolean {
  try { context(sessionId); return true } catch { return false }
}
function target(sessionId: string, slug: string) {
  const { session } = context(sessionId)
  return resolveRoutingTarget(listAgentWorkspaces(), getPersonalRoutingDirectory(sessionId), session.workspaceId!, slug)
}
export async function personalReadWorkspaceMemory(sessionId: string, slug: string, file?: string): Promise<string> {
  const workspace = target(sessionId, slug)
  const root = join(configRoot(), 'agent-workspaces', workspace.slug)
  return readWorkspaceMemoryFile({
    workspace: root,
    workspacesRoot: join(configRoot(), 'agent-workspaces'),
    currentWorkspaceId: context(sessionId).workspace.id,
    workspaces: listAgentWorkspaces(),
  }, file)
}
async function eligible(sessionId: string, triggeredBy?: string): Promise<boolean> {
  const { session } = context(sessionId)
  if (suggestionInapplicable(session, triggeredBy)) return false
  const { feishuBridgeManager } = await import('./feishu-bridge-manager')
  // Desktop session mirrors are not Feishu-origin sessions. Legacy bindings are Feishu-origin.
  const feishuSource = feishuBridgeManager.listAllBindings().some(b => b.sessionId === sessionId && b.source !== 'session-mirror')
  return !feishuSource && !await hasPersistedFeishuOrigin(configRoot(), sessionId)
}
function emit(sessionId: string, suggestion: WorkspaceMoveBanner | null): void {
  getMainWindow()?.webContents.send(PERSONAL_ROUTING_CHANNELS.changed, { sessionId, suggestion })
}
export async function getPersonalWorkspaceMove(sessionId: string): Promise<WorkspaceMoveBanner | null> {
  try {
    context(sessionId)
    if (readState(sessionId)?.suggestion?.status !== 'pending' || !await eligible(sessionId)) return null
    // Eligibility reads offline binding files asynchronously; don't resurrect a concurrently dismissed banner.
    const suggestion = readState(sessionId)?.suggestion
    if (!suggestion || suggestion.status !== 'pending') return null
    if (suggestion.newWorkspace) {
      const created = suggestion.createdWorkspace ? getAgentWorkspace(suggestion.createdWorkspace.id) : undefined
      if (suggestion.createdWorkspace && (!created || !routingWorkspaceAllowed(created) || created.externalAccess === 'read-only')) return null
      if (created?.id === context(sessionId).workspace.id) return null
      return { ...suggestion, sessionId, ...(created ? { targetWorkspaceId: created.id } : {}), targetWorkspaceName: created?.name ?? suggestion.newWorkspace.name }
    }
    const ws = target(sessionId, suggestion.workspace)
    return { ...suggestion, sessionId, targetWorkspaceId: ws.id, targetWorkspaceName: ws.name }
  } catch { return null }
}
export async function suggestPersonalWorkspaceMove(sessionId: string, input: WorkspaceMoveRequest, triggeredBy?: string): Promise<string> {
  const request = normalizeWorkspaceMoveRequest(input)
  if (!await eligible(sessionId, triggeredBy)) return '不适用：定时任务、协作子会话和飞书来源会话不显示搬移建议。'
  const proposed = request.newWorkspace ? { newWorkspace: request.newWorkspace } : request.workspace!
  let state = readState(sessionId)
  if (state?.suggestion) return proposeWorkspaceMove(state.suggestion, proposed, request.reason).message
  if (request.newWorkspace) {
    const conflict = findWorkspaceNameConflict(listAgentWorkspaces(), request.newWorkspace.name)
    if (conflict) return workspaceNameConflictMessage(conflict)
  } else target(sessionId, request.workspace!)
  getPersonalRoutingDirectory(sessionId, true)
  state = readState(sessionId)!
  // No await between state read and atomic write: simultaneous calls cannot create two suggestions.
  const next = proposeWorkspaceMove(state.suggestion, proposed, request.reason)
  writeState(sessionId, { ...state, suggestion: next.suggestion })
  emit(sessionId, await getPersonalWorkspaceMove(sessionId))
  return next.message
}

const creations = new Map<string, Promise<AgentWorkspace>>()
/** Desktop-confirmed preparation. The renderer then invokes the unchanged move IPC. */
export function preparePersonalNewWorkspaceMove(sessionId: string, isBusy: (id: string) => boolean): Promise<AgentWorkspace> {
  const existing = creations.get(sessionId)
  if (existing) return existing
  const operation = createPersonalRoutingWorkspace(sessionId, isBusy).finally(() => creations.delete(sessionId))
  creations.set(sessionId, operation)
  return operation
}
async function createPersonalRoutingWorkspace(sessionId: string, isBusy: (id: string) => boolean): Promise<AgentWorkspace> {
  if (!await eligible(sessionId)) throw new Error('此会话不适用新建工作区建议。')
  const source = context(sessionId).workspace.id
  if (isBusy(sessionId)) throw new Error('会话仍在启动、运行或有排队消息，请等本轮结束后再新建并移动。')
  const state = readState(sessionId)
  const suggestion = state?.suggestion
  if (!state || suggestion?.status !== 'pending' || !suggestion.newWorkspace) throw new Error('没有待用户确认的新工作区建议。')
  const proposal = normalizeWorkspaceMoveRequest(suggestion).newWorkspace!
  let created: AgentWorkspace | undefined
  try {
    if (suggestion.createdWorkspace) {
      created = getAgentWorkspace(suggestion.createdWorkspace.id)
      if (!created) throw new Error('此前创建的工作区已不存在，未重新创建或移动。')
    } else {
      const conflict = findWorkspaceNameConflict(listAgentWorkspaces(), proposal.name)
      if (conflict) throw new Error(workspaceNameConflictMessage(conflict))
      // Pass only a name: never inherit externalAccess/project roots from the source or model input.
      created = await createAgentWorkspace({ name: proposal.name })
    }
    const latest = readState(sessionId)
    if (!latest?.suggestion?.newWorkspace || latest.suggestion.newWorkspace.name !== proposal.name || latest.suggestion.newWorkspace.description !== proposal.description) throw new Error('原建议已改变，请重新检查，未自动移动。')
    const next = { ...latest, suggestion: { ...latest.suggestion, createdWorkspace: { id: created.id, slug: created.slug, name: created.name } } }
    // Persist the actual slug before settings I/O so retries reuse this workspace instead of duplicating it.
    writeState(sessionId, next)
    if (next.suggestion.status !== 'pending') throw new Error('用户已关闭建议，未自动移动。')
    if (context(sessionId).workspace.id !== source || isBusy(sessionId)) throw new Error('会话所属工作区或运行状态已改变，请等本轮结束后再操作。')
    const liveCreated = getAgentWorkspace(created.id)
    if (!liveCreated) throw new Error('已建目标工作区已不存在，未移动。')
    created = liveCreated
    if (created.externalAccess !== undefined && created.externalAccess !== 'read-write') throw new Error('新建目标不是默认可写工作区，已拒绝移动。')
    saveRoutingWorkspaceDescription(join(configRoot(), 'personal-settings.json'), created.slug, proposal.description)
    emit(sessionId, { ...next.suggestion, sessionId, targetWorkspaceId: created.id, targetWorkspaceName: created.name })
    return created
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误'
    throw new Error(created ? `工作区「${created.name}」已创建并保留；${message}。尚未移动，可重试或手动使用该工作区。` : message)
  }
}
export async function dismissPersonalWorkspaceMove(sessionId: string): Promise<void> {
  context(sessionId)
  const state = readState(sessionId)
  if (state?.suggestion?.status === 'pending') writeState(sessionId, { ...state, suggestion: { ...state.suggestion, status: 'dismissed' } })
  emit(sessionId, null)
}
/** Called only after the existing user-confirmed move has succeeded. */
export function personalWorkspaceMoved(sessionId: string, targetWorkspaceId: string): void {
  let state: RoutingState | undefined
  try { state = readState(sessionId) } catch { return }
  if (state?.suggestion?.status === 'pending' && (state.suggestion.newWorkspace ? state.suggestion.createdWorkspace?.id === targetWorkspaceId : getAgentWorkspace(targetWorkspaceId)?.slug === state.suggestion.workspace)) {
    try { writeState(sessionId, { ...state, suggestion: { ...state.suggestion, status: 'accepted' } }) } catch { /* A successful move must not be reported as failed by optional UI state. */ }
    emit(sessionId, null)
  }
}
export function registerPersonalWorkspaceRoutingIpc(ipc: { handle: (channel: string, listener: (event: unknown, input: { sessionId: string }) => unknown) => void }, isBusy: (id: string) => boolean): void {
  ipc.handle(PERSONAL_ROUTING_CHANNELS.get, (_event, input) => getPersonalWorkspaceMove(input?.sessionId))
  ipc.handle(PERSONAL_ROUTING_CHANNELS.create, (_event, input) => preparePersonalNewWorkspaceMove(input?.sessionId, isBusy))
  ipc.handle(PERSONAL_ROUTING_CHANNELS.dismiss, (_event, input) => dismissPersonalWorkspaceMove(input?.sessionId))
}
