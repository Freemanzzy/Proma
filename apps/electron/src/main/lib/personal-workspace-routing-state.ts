import { mkdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeTextFileAtomic } from './safe-file'
import { normalizeWorkspaceMoveRequest, type RoutingState } from './personal-workspace-routing'

function statePath(directory: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('无效的会话 ID。')
  return join(directory, `${sessionId}.json`)
}
export function readRoutingState(directory: string, sessionId: string): RoutingState | undefined {
  const path = statePath(directory, sessionId)
  if (!existsSync(path)) return undefined
  // A corrupted state must not silently reset a dismissed/accepted suggestion.
  if (statSync(path).size > 128 * 1024) throw new Error('工作区路由状态过大，请由维护者检查。')
  const state = JSON.parse(readFileSync(path, 'utf8')) as RoutingState
  if (!state || state.version !== 1 || typeof state.workspaceId !== 'string' || (state.instructions !== undefined && typeof state.instructions !== 'string') || !Array.isArray(state.directory) || state.directory.some(w => !w || typeof w.slug !== 'string' || typeof w.name !== 'string')) throw new Error('工作区路由状态无效，请由维护者检查。')
  if (state.suggestion) {
    const suggestion = state.suggestion
    normalizeWorkspaceMoveRequest(suggestion)
    if (!['pending', 'dismissed', 'accepted'].includes(suggestion.status)) throw new Error('工作区路由建议状态无效。')
    if (suggestion.createdWorkspace && (!suggestion.newWorkspace || typeof suggestion.createdWorkspace.id !== 'string' || typeof suggestion.createdWorkspace.slug !== 'string' || typeof suggestion.createdWorkspace.name !== 'string')) throw new Error('新工作区创建状态无效。')
  }
  return state
}
export function writeRoutingState(directory: string, sessionId: string, state: RoutingState): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (Buffer.byteLength(JSON.stringify(state)) > 128 * 1024) throw new Error('工作区路由状态过大。')
  writeTextFileAtomic(statePath(directory, sessionId), JSON.stringify(state))
}
