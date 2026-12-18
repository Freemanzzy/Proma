import { closeSync, fstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getConfigDir, getWorkspaceMcpPath } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import { isPersonalOAuthLoopback } from './personal-mcp-loopback-oauth'
import { createPersonalT3StopSync, formatT3StopFeedback, isT3StopSessionAllowed, type T3StopConnection, type T3StopOutcome } from './personal-t3-stop-sync'
import { queryT3Thread } from './personal-t3-watch-io'
import { recordPersonalInfo } from './personal-log-writer'

export function readT3AuthAutoRenewEnabled(path = join(getConfigDir(), 'personal-settings.json')): boolean {
  try {
    const settings = readSmallJson(path)
    return !!settings && typeof settings === 'object' && !Array.isArray(settings) && settings.t3AuthAutoRenew !== false
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
}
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
export function t3McpUrl(): string {
  try {
    const runtime = readSmallJson(join(homedir(), '.t3', 'userdata', 'server-runtime.json'))
    if (typeof runtime?.origin === 'string' && isPersonalOAuthLoopback(runtime.origin)) return new URL('/mcp', runtime.origin).toString()
  } catch { /* T3 has not started yet; use its documented loopback default. */ }
  return 'http://127.0.0.1:3773/mcp'
}
export function isNormalT3McpEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.type !== 'http' || typeof entry.url !== 'string' || !isPersonalOAuthLoopback(entry.url)) return false
  const url = new URL(entry.url)
  return url.pathname === '/mcp' && !url.search && !url.hash
}
/** Inspect raw data before calling a writer that normalizes/drops malformed entries. */
export async function provisionT3ConnectionIfSafe(path: string, server: string, create: () => Promise<void>, warn: (message: string) => void): Promise<void> {
  try {
    const raw = readSmallJson(path)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.servers || typeof raw.servers !== 'object' || Array.isArray(raw.servers)) {
      warn('原始 MCP 配置无效，未补建 T3 连接'); return
    }
    if (Object.values(raw.servers).some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      warn(Object.hasOwn(raw.servers, server) && (!raw.servers[server] || typeof raw.servers[server] !== 'object' || Array.isArray(raw.servers[server]))
        ? '原始 MCP 已有异常同名条目，未补建 T3 连接' : '原始 MCP 含损坏条目，未补建 T3 连接'); return
    }
    if (Object.hasOwn(raw.servers, server)) {
      const entry = raw.servers[server]
      if (!isNormalT3McpEntry(entry)) warn('原始 MCP 已有异常同名条目，未补建 T3 连接')
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { warn('原始 MCP 配置无法读取或解析，未补建 T3 连接'); return }
  }
  await create()
}
/** Install-time/startup registration is non-secret, disabled, no network or browser authorization. */
export async function ensurePersonalT3StopConnection(): Promise<void> {
  const settings = readT3StopSettings()
  if (!settings.enabled) return
  const { getAgentWorkspaceBySlug } = await import('./agent-workspace-manager')
  const workspace = getAgentWorkspaceBySlug(settings.workspace)
  if (!workspace || (workspace.externalAccess !== undefined && workspace.externalAccess !== 'read-write')) return
  const { configureWorkspaceMcp } = await import('./mcp-configuration-service')
  await provisionT3ConnectionIfSafe(getWorkspaceMcpPath(settings.workspace), settings.server, async () => {
    const url = t3McpUrl()
    await configureWorkspaceMcp(settings.workspace, {
      name: settings.server, type: 'http', url, enabled: false,
      // Leave authorize/token to discovery: validates issuer, all endpoints and supported grants.
      oauth: { provider: 't3', registrationEndpoint: new URL('/oauth/mcp/register', url).toString(), scopes: ['orchestration:read', 'orchestration:operate'] },
    })
    recordPersonalInfo('T3 停止同步', '已添加 disabled T3 MCP；请由用户从卡片完成授权，保持关闭')
  }, message => console.warn(`[T3 停止同步] ${message}`))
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
  renew: async () => (await import('./personal-t3-auth-renew-service')).renewPersonalT3AuthForStop(),
  authWarning: async () => (await import('./personal-t3-auth-renew-service')).personalT3AuthNeedsManualAuthorization(),
  feedback: (_id, outcomes) => {
    const message = formatT3StopFeedback(outcomes)
    if (outcomes.some(o => o !== 'interrupted' && o !== 'idle')) console.warn(`[T3 停止同步] ${message}`)
    else recordPersonalInfo('T3 停止同步', message)
  },
})
