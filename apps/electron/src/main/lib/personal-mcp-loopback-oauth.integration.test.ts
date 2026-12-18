import { spawnSync } from 'node:child_process'
import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

if (process.env.PROMA_LOOPBACK_OAUTH_TEST_FILE !== import.meta.path) {
  test('loopback OAuth discovery/DCR/PKCE/token and expiry (isolated synthetic server)', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], { env: { ...process.env, PROMA_LOOPBACK_OAUTH_TEST_FILE: import.meta.path }, encoding: 'utf8', timeout: 30_000 })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 35_000)
} else {
  const home = mkdtempSync(join(os.tmpdir(), 'proma-local-oauth-'))
  process.env.HOME = home
  delete process.env.PROMA_DEV_DATA_DIR_NAME
  mock.module('node:os', () => ({ ...os, homedir: () => home }))
  const opened: URL[] = []
  mock.module('electron', () => ({
    app: { isPackaged: true },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
    shell: { async openExternal(value: string) { const url = new URL(value); opened.push(url); const redirect = new URL(url.searchParams.get('redirect_uri')!); redirect.searchParams.set('code', 'synthetic-code'); redirect.searchParams.set('state', url.searchParams.get('state')!); expect(redirect.hostname).toBe('127.0.0.1'); expect((await fetch(redirect)).status).toBe(200) } },
  }))
  mock.module('./oauth-proxy-scope', () => ({ runWithOAuthProxyScope: (operation: () => Promise<unknown>) => operation() }))
  const oauth = await import('./mcp-oauth-service')
  const { readT3StopSettings, readT3AuthAutoRenewEnabled } = await import('./personal-t3-stop-sync-service')
  let mode = 'valid'
  let registrationCount = 0
  let exchangeCount = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname
    const origin = `http://127.0.0.1:${server.port}`
    if (path === '/.well-known/oauth-protected-resource/mcp') {
      if (mode === 'redirect') return new Response(null, { status: 302, headers: { Location: 'http://remote.invalid/discovery' } })
      return Response.json({ authorization_servers: [mode === 'issuer' ? 'http://remote.invalid' : origin], scopes_supported: ['orchestration:read', 'orchestration:operate'] })
    }
    if (path === '/.well-known/oauth-authorization-server') return Response.json({ authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register', revocation_endpoint: mode === 'revoke' ? 'https://remote.invalid/revoke' : origin + '/revoke', grant_types_supported: ['authorization_code'] })
    if (path === '/register') {
      registrationCount++
      const b = await request.json() as any
      expect(b.grant_types).toEqual(['authorization_code']); expect(b.token_endpoint_auth_method).toBe('none')
      expect(b.redirect_uris[0]).toStartWith('http://127.0.0.1:')
      return Response.json({ client_id: 'synthetic-client' }, { status: 201 })
    }
    if (path === '/token') {
      exchangeCount++
      const b = new URLSearchParams(await request.text())
      expect(b.get('grant_type')).toBe('authorization_code'); expect(b.get('resource')).toBe(origin + '/mcp'); expect(b.get('code_verifier')!.length).toBeGreaterThan(40)
      return Response.json({ access_token: 'synthetic-token', expires_in: mode === 'expires' ? 1 : 3600 })
    }
    return new Response(null, { status: 404 })
  } })
  const input = { workspaceSlug: 'fixture', serverName: 't3', provider: 't3', serverUrl: `http://127.0.0.1:${server.port}/mcp` }
  test('discovery validates loopback, registers auth-code-only, uses PKCE and loopback callback', async () => {
    await oauth.startMcpOAuth(input)
    expect(registrationCount).toBe(1); expect(exchangeCount).toBe(1)
    expect(opened[0]!.searchParams.get('code_challenge_method')).toBe('S256')
    expect(opened[0]!.searchParams.get('scope')).toBe('orchestration:read orchestration:operate')
    expect(await oauth.getMcpOAuthHeaders('fixture', 't3', input.serverUrl)).toEqual({ Authorization: 'Bearer synthetic-token' })
  })
  test('no refresh grant/token means expiry asks for user reauthorization', async () => {
    mode = 'expires'; await oauth.startMcpOAuth(input)
    const before = exchangeCount
    await expect(oauth.getMcpOAuthHeaders('fixture', 't3', input.serverUrl)).rejects.toThrow('重新授权')
    expect(exchangeCount).toBe(before)
  })
  test.each(['issuer', 'revoke', 'redirect'])('invalid %s does not register or open a browser', async value => {
    mode = value
    const before = opened.length, registered = registrationCount
    await expect(oauth.startMcpOAuth(input)).rejects.toThrow()
    expect(opened).toHaveLength(before); expect(registrationCount).toBe(registered)
  })
  test('settings absent defaults on; explicit false, object override and corruption are respected', async () => {
    const path = join(home, 'settings.json')
    const { writeFile } = await import('node:fs/promises')
    expect(readT3StopSettings(path)).toEqual({ enabled: true, workspace: 'default', server: 't3' })
    await writeFile(path, JSON.stringify({ t3StopSync: false })); expect(readT3StopSettings(path).enabled).toBe(false)
    await writeFile(path, JSON.stringify({ t3StopSync: { workspace: 'other', server: 'custom' } })); expect(readT3StopSettings(path)).toEqual({ enabled: true, workspace: 'other', server: 'custom' })
    await writeFile(path, 'broken'); expect(readT3StopSettings(path).enabled).toBe(false)
  })
  test('auto-renew settings default enabled, false and corrupt fail closed', async () => {
    const path = join(home, 'renew-settings.json')
    const { writeFile } = await import('node:fs/promises')
    expect(readT3AuthAutoRenewEnabled(path)).toBe(true)
    await writeFile(path, '{}'); expect(readT3AuthAutoRenewEnabled(path)).toBe(true)
    await writeFile(path, '{"t3AuthAutoRenew":false}'); expect(readT3AuthAutoRenewEnabled(path)).toBe(false)
    await writeFile(path, 'broken'); expect(readT3AuthAutoRenewEnabled(path)).toBe(false)
  })
  test('renewal credential bridge is URL-bound, encrypted and compare-and-swap preserves manual auth/removal', async () => {
    mode = 'valid'
    await oauth.startMcpOAuth({ ...input, workspaceSlug: 'default' })
    const previous = oauth.readPersonalT3OAuthCredential(input.serverUrl)!
    expect(previous.accessToken).toBe('synthetic-token')
    expect(oauth.readPersonalT3OAuthCredential('http://localhost:1/mcp')).toBeUndefined()
    const next = { ...previous, accessToken: 'synthetic-renewed-token' }
    expect(oauth.replacePersonalT3OAuthCredential(previous, next)).toBe(true)
    expect(await oauth.getMcpOAuthHeaders('default', 't3', input.serverUrl)).toEqual({ Authorization: 'Bearer synthetic-renewed-token' })
    expect(oauth.replacePersonalT3OAuthCredential(previous, { ...next, accessToken: 'stale-overwrite' })).toBe(false)
    const { getMcpOAuthCredentialsPath } = await import('./config-paths')
    const bytes = await (await import('node:fs/promises')).readFile(getMcpOAuthCredentialsPath(), 'utf8')
    expect(bytes).not.toContain('synthetic-renewed-token')
    oauth.deleteMcpCredential('default', 't3')
    expect(oauth.replacePersonalT3OAuthCredential(next, previous)).toBe(false)
  })
  const { afterAll } = await import('bun:test')
  afterAll(() => { server.stop(true); rmSync(home, { recursive: true, force: true }) })
}
