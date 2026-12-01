/** Personal Web Remote terminal boundary. Desktop IPC handlers remain unchanged. */
export const REMOTE_TERMINAL_RESYNC = 'web-remote:terminal-resync'
export const REMOTE_TERMINAL_LIST = 'web-remote:list-session-terminals'
export const REMOTE_TERMINAL_CALLS = new Set(['terminal:input', 'terminal:snapshot', REMOTE_TERMINAL_LIST])
export const REMOTE_TERMINAL_EVENTS = new Set(['terminal:output', 'terminal:exit', 'terminal:agent-open', 'terminal:agent-close'])

export interface RemoteTerminalScopes {
  getTerminalSessionId?(terminalId: string): string | undefined
  getSessionMeta(sessionId: string): { workspaceId?: string } | undefined
  listWorkspaces(): Array<{ id: string; externalAccess?: string }>
}

/** Never trust caller-supplied sessionId on a terminalId-bearing request or event. */
export function remoteTerminalSession(channel: string, args: unknown[], scopes: RemoteTerminalScopes): string | undefined {
  const input = args[0]
  if (channel === REMOTE_TERMINAL_LIST) {
    return input && typeof input === 'object' && typeof (input as { sessionId?: unknown }).sessionId === 'string'
      ? (input as { sessionId: string }).sessionId : undefined
  }
  const id = channel === 'terminal:snapshot' ? input
    : input && typeof input === 'object' ? (input as { terminalId?: unknown }).terminalId : undefined
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return undefined
  const owner = scopes.getTerminalSessionId?.(id)
  if (REMOTE_TERMINAL_EVENTS.has(channel) && input && typeof input === 'object') {
    const claimed = (input as { sessionId?: unknown }).sessionId
    if (claimed !== undefined && claimed !== owner) return undefined
  }
  return owner
}

export function remoteTerminalWorkspaceAllowed(sessionId: string | undefined, scopes: RemoteTerminalScopes): boolean {
  if (!sessionId) return false
  const workspaceId = scopes.getSessionMeta(sessionId)?.workspaceId
  const workspace = scopes.listWorkspaces().find((item) => item.id === workspaceId)
  return !!workspace && (workspace.externalAccess === undefined || workspace.externalAccess === 'read-write')
}

export function parseRemoteTerminalInput(value: unknown): { terminalId: string; data: string; mode: 'text' | 'password' | 'key' } {
  const input = value as { terminalId?: unknown; data?: unknown; mode?: unknown } | null
  if (!input || typeof input.terminalId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.terminalId)
    || typeof input.data !== 'string' || Buffer.byteLength(input.data) > 64 * 1024
    || !['text', 'password', 'key'].includes(String(input.mode))) throw new Error('终端输入无效')
  if (input.mode === 'key' && !['\r', '\x03', '\x1b[A', '\x1b[B', '\t', '\x1b'].includes(input.data)) throw new Error('终端快捷键无效')
  return input as { terminalId: string; data: string; mode: 'text' | 'password' | 'key' }
}

export function remoteTerminalAudit(sessionId: string, input: ReturnType<typeof parseRemoteTerminalInput>): string {
  return `sessionId=${sessionId.slice(0, 8)} terminalId=${input.terminalId.slice(0, 8)} bytes=${Buffer.byteLength(input.data)} mode=${input.mode}`
}

export async function executeRemoteTerminal(channel: string, args: unknown[], sessionId: string, allowed: () => boolean): Promise<unknown> {
  const service = await import('./terminal-service')
  if (!allowed()) throw new Error('终端未授权')
  if (channel === REMOTE_TERMINAL_LIST) return service.listSessionTerminals(sessionId)
  if (channel === 'terminal:snapshot') return service.getTerminalSnapshot(args[0] as string)
  const input = parseRemoteTerminalInput(args[0])
  const { recordPersonalInfo } = await import('./personal-log-writer')
  if (!allowed()) throw new Error('终端未授权')
  // Only this metadata reaches the audit sink. No input, error detail or request-key logging.
  recordPersonalInfo('Web Remote 终端', remoteTerminalAudit(sessionId, input))
  await service.writeTerminal({ terminalId: input.terminalId, data: input.data })
  return null
}

/** The synthetic recipe endpoint is never available in packaged or real-data dev builds. */
export function personalTerminalFixtureEnabled(packaged: boolean, dev: string | undefined, dir: string): boolean {
  return !packaged && dev === '1' && dir === '.proma-dev-fixture'
}
