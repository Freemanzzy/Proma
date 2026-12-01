import { describe, expect, test } from 'bun:test'
import { personalTerminalFixtureEnabled, parseRemoteTerminalInput, remoteTerminalAudit, remoteTerminalSession, remoteTerminalWorkspaceAllowed } from './personal-remote-terminal'

const scopes = {
  getTerminalSessionId: (id: string) => id === 'owned-terminal' ? 'session-owned-123' : undefined,
  getSessionMeta: (id: string) => id === 'session-owned-123' ? { workspaceId: 'workspace' } : undefined,
  listWorkspaces: () => [{ id: 'workspace', externalAccess: 'read-write' }],
}

describe('personal remote terminal boundary', () => {
  test('synthetic recipe endpoint is isolated to unpackaged dev fixture only', () => {
    expect(personalTerminalFixtureEnabled(false, '1', '.proma-dev-fixture')).toBe(true)
    for (const packaged of [false, true]) for (const dev of [undefined, '0', '1']) for (const dir of ['.proma', '.proma-dev', '.proma-dev-fixture', '.proma-dev-other']) {
      if (!packaged && dev === '1' && dir === '.proma-dev-fixture') continue
      expect(personalTerminalFixtureEnabled(packaged, dev, dir)).toBe(false)
    }
  })
  test('terminal ownership is taken only from main registry, not supplied sessionId', () => {
    expect(remoteTerminalSession('terminal:input', [{ terminalId: 'owned-terminal', sessionId: 'forged' }], scopes)).toBe('session-owned-123')
    expect(remoteTerminalSession('terminal:snapshot', ['unknown', { sessionId: 'session-owned-123' }], scopes)).toBeUndefined()
    expect(remoteTerminalSession('terminal:output', [{ terminalId: 'unknown', sessionId: 'session-owned-123' }], scopes)).toBeUndefined()
    expect(remoteTerminalSession('terminal:agent-open', [{ terminalId: 'owned-terminal', sessionId: 'forged' }], scopes)).toBeUndefined()
    expect(remoteTerminalSession('terminal:agent-open', [{ terminalId: 'owned-terminal', sessionId: 'session-owned-123' }], scopes)).toBe('session-owned-123')
    expect(remoteTerminalSession('web-remote:list-session-terminals', [{ sessionId: 'session-owned-123' }], scopes)).toBe('session-owned-123')
  })

  test('missing, confined, read-only and unrecognized access modes fail closed', () => {
    expect(remoteTerminalWorkspaceAllowed('session-owned-123', scopes)).toBe(true)
    for (const externalAccess of ['confined', 'read-only', 'unknown']) {
      expect(remoteTerminalWorkspaceAllowed('session-owned-123', { ...scopes, listWorkspaces: () => [{ id: 'workspace', externalAccess }] })).toBe(false)
    }
    expect(remoteTerminalWorkspaceAllowed('unknown', scopes)).toBe(false)
    expect(remoteTerminalWorkspaceAllowed('session-owned-123', { ...scopes, listWorkspaces: () => [] })).toBe(false)
  })

  test('password audit has only IDs, UTF-8 bytes and mode, never data', () => {
    const data = 'PROMA_UNIT_PASSWORD_SENTINEL_密码\r'
    const input = parseRemoteTerminalInput({ terminalId: 'owned-terminal', data, mode: 'password' })
    const audit = remoteTerminalAudit('session-owned-123', input)
    expect(audit).toBe(`sessionId=session- terminalId=owned-te bytes=${Buffer.byteLength(data)} mode=password`)
    expect(audit).not.toContain(data)
  })

  test('input validates sizes and explicit modes; keys are an exact allowlist', () => {
    for (const data of ['\r', '\x03', '\x1b[A', '\x1b[B', '\t', '\x1b']) {
      expect(parseRemoteTerminalInput({ terminalId: 'owned-terminal', data, mode: 'key' }).data).toBe(data)
    }
    for (const value of [null, { terminalId: 'owned-terminal', data: 'x' }, { terminalId: 'owned-terminal', data: 'x', mode: 'key' }, { terminalId: 'owned-terminal', data: '汉'.repeat(30_000), mode: 'password' }]) {
      expect(() => parseRemoteTerminalInput(value)).toThrow()
    }
  })
})
