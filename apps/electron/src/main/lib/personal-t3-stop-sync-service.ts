import { closeSync, fstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getConfigDir, getWorkspaceMcpPath } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import { isPersonalOAuthLoopback } from './personal-mcp-loopback-oauth'
import { createPersonalT3StopSync, formatT3StopFeedback, isT3StopSessionAllowed, type T3StopConnection, type T3StopOutcome } from './personal-t3-stop-sync'
import { queryT3Thread } from './personal-t3-watch-io'
import { recordPersonalInfo } from './personal-log-writer'

function readSmallJson(path: string): any {
  let fd: number | undefined
  try { fd = openRegularFileSync(path); if (fstatSync(fd).size > 256 * 1024) throw new Error('oversize'); return JSON.parse(readFileSync(fd, 'utf8')) }
  finally { if (fd !== undefined) closeSync(fd) }
}
export function readT3StopSettings(path = join(getConfigDir(), 'personal-settings.json')): { enabled: boolean; workspace: string; server: string } {
  try {
    const settings = readSmallJson(path)
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid')
    const value = settings.t3StopSync
    return { enabled: value !== false && value?.enabled !== false, workspace: typeof value?.workspace === 'string' ? value.workspace : 'default', server: typeof value?.server === 'string' ? value.server : 't3' }
  } catch (error) { return { enabled: (error as NodeJS.ErrnoException).code === 'ENOENT', workspace: 'default', server: 't3' } }
}
/** Runtime origin is authoritative for creating a missing connection, never for rebinding credentials. */
function t3McpUrl(): string {
  try {
    const runtime = readSmallJson(join(homedir(), '.t3', 'userdata', 'server-runtime.json'))
    if (typeof runtime?.origin === 'string' && isPersonalOAuthLoopback(runtime.origin)) return new URL('/mcp', runtime.origin).toString()
  } catch { /* T3 has not started yet; use its documented loopback default. */ }
  return 'http://127.0.0.1:3773/mcp'
}
/** Install-time/startup registration is non-secret, disabled, no network or browser authorization. */
export async function ensurePersonalT3StopConnection(): Promise<void> {
  const settings = readT3StopSettings()
  if (!settings.enabled) return
  const { getAgentWorkspaceBySlug, getWorkspaceMcpConfig } = await import('./agent-workspace-manager')
  const workspace = getAgentWorkspaceBySlug(settings.workspace)
  if (!workspace || (workspace.externalAccess !== undefined && workspace.externalAccess !== 'read-write')) return
  // The upstream reader falls back to empty config on corruption. Never use that
  // fallback to auto-overwrite a damaged user MCP file.
  try {
    const raw = readSmallJson(getWorkspaceMcpPath(settings.workspace))
    if (!raw || typeof raw !== 'object' || !raw.servers || typeof raw.servers !== 'object' || Array.isArray(raw.servers)) return
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return }
  if (getWorkspaceMcpConfig(settings.workspace).servers[settings.server]) return
  const url = t3McpUrl()
  const { configureWorkspaceMcp } = await import('./mcp-configuration-service')
  await configureWorkspaceMcp(settings.workspace, {
    name: settings.server, type: 'http', url, enabled: false,
    // Leave authorize/token to discovery: validates issuer, all endpoints and supported grants.
    oauth: { provider: 't3', registrationEndpoint: new URL('/oauth/mcp/register', url).toString(), scopes: ['orchestration:read', 'orchestration:operate'] },
  })
  recordPersonalInfo('T3 停止同步', '已添加 disabled T3 MCP；请由用户从卡片完成授权，保持关闭')
}
async function allowed(sessionId: string): Promise<boolean> {
  const { getAgentSessionMeta } = await import('./agent-session-manager')
  const { getAgentWorkspace } = await import('./agent-workspace-manager')
  const meta = getAgentSessionMeta(sessionId)
  return isT3StopSessionAllowed(meta, meta?.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined)
}
async function connection(): Promise<T3StopConnection | T3StopOutcome> {
  const settings = readT3StopSettings()
  const { getWorkspaceMcpConfig } = await import('./agent-workspace-manager')
  const entry = getWorkspaceMcpConfig(settings.workspace).servers[settings.server]
  if (!entry || entry.type !== 'http' || !entry.url || !entry.oauth || !isPersonalOAuthLoopback(entry.url)) return 'not-configured'
  const { getMcpOAuthHeaders } = await import('./mcp-oauth-service')
  const headers = await getMcpOAuthHeaders(settings.workspace, settings.server, entry.url)
  if (!headers?.Authorization?.startsWith('Bearer ')) return 'reauthorize'
  return { url: entry.url, headers }
}
export const requestPersonalT3StopSync = createPersonalT3StopSync({
  enabled: () => readT3StopSettings().enabled,
  allowed,
  take: async id => (await import('./personal-t3-watch-service')).takePersonalT3WatchesForUserStop(id),
  query: id => queryT3Thread(id),
  connection,
  feedback: (_id, outcomes) => {
    const message = formatT3StopFeedback(outcomes)
    if (outcomes.some(o => o !== 'interrupted' && o !== 'idle')) console.warn(`[T3 停止同步] ${message}`)
    else recordPersonalInfo('T3 停止同步', message)
  },
})
