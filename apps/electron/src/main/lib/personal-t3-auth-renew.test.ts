import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpOAuthCredential } from './mcp-oauth-service'
import { createT3AuthRenewal, shouldRenewT3Auth, T3_AUTH_CHECK_INTERVAL } from './personal-t3-auth-renew'
import type { T3Runner } from './personal-t3-watch-io'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const c of cleanups.splice(0)) await c() })
const DAY = 86_400_000
const pairingCode = '23456789ABCD'
const oldToken = 'synthetic-sensitive-old-token'
const newToken = 'synthetic-sensitive-new-token'
const clientId = 'synthetic-sensitive-client-id'
const authCode = 'synthetic-sensitive-auth-code'
async function fixture(realCli = false) {
  let time = 10 * DAY
  let enabled = true
  let mode = 'valid'
  let saves = 0, pairingCreates = 0, pairingRevokes = 0
  const warnings: string[] = [], infos: string[] = [], revoked: string[] = []
  let authorization: any
  const requests: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname
    const origin = `http://127.0.0.1:${server.port}`
    requests.push(path)
    expect(request.headers.get('cookie')).toBeNull()
    expect(request.headers.get('authorization')).toBeNull()
    if (path === '/oauth/mcp/register') {
      const b = await request.json() as any
      expect(b.grant_types).toEqual(['authorization_code'])
      expect(b.token_endpoint_auth_method).toBe('none')
      return Response.json({ client_id: clientId }, { status: 201 })
    }
    if (path === '/oauth/mcp/approval') {
      if (mode === 'redirect') return new Response(null, { status: 302, headers: { Location: origin + '/forbidden' } })
      authorization = await request.json()
      expect(authorization.client_id).toBe(clientId)
      expect(authorization.code_challenge_method).toBe('S256')
      expect(authorization.resource).toBe(origin + '/mcp')
      return Response.json({ clientName: 'Proma', redirectHost: '127.0.0.1', environmentHost: '127.0.0.1' })
    }
    if (path === '/oauth/mcp/decision') {
      const b = await request.json() as any
      expect(b.authorization).toEqual(authorization)
      expect(b.decision).toEqual({ _tag: 'pairing-code', access: 'approval-required', code: pairingCode })
      if (mode === 'decision') return Response.json({ error: 'denied ' + pairingCode }, { status: 400 })
      const redirect = new URL(authorization.redirect_uri)
      redirect.searchParams.set('state', mode === 'state' ? 'wrong' : authorization.state)
      redirect.searchParams.set('code', authCode)
      redirect.searchParams.set('iss', origin)
      if (mode === 'callback') redirect.hostname = 'remote.invalid'
      return Response.json({ redirectTo: redirect.toString() })
    }
    if (path === '/oauth/mcp/token') {
      const b = new URLSearchParams(await request.text())
      expect(b.get('grant_type')).toBe('authorization_code')
      expect(b.get('code')).toBe(authCode)
      expect(b.get('client_id')).toBe(clientId)
      expect(b.get('redirect_uri')).toBe(authorization.redirect_uri)
      expect(createHash('sha256').update(b.get('code_verifier')!).digest('base64url')).toBe(authorization.code_challenge)
      if (mode === 'token') return Response.json({ error: 'bad ' + authCode + clientId }, { status: 400 })
      return Response.json({ access_token: newToken, token_type: 'Bearer', expires_in: 30 * 86400, scope: 'orchestration:read orchestration:operate' + (mode === 'scope' ? ' settings:write' : '') })
    }
    if (path === '/oauth/mcp/revoke') {
      revoked.push(new URLSearchParams(await request.text()).get('token')!)
      return new Response(null, { status: mode === 'revoke' ? 500 : 200 })
    }
    return new Response(null, { status: 404 })
  } })
  cleanups.push(() => { server.stop(true) })
  const url = `http://127.0.0.1:${server.port}/mcp`
  let credential: McpOAuthCredential | undefined = { provider: 't3', serverUrl: url, tokenEndpoint: new URL('/oauth/mcp/token', url).toString(), accessToken: oldToken, clientId, expiresAt: time + DAY }
  let cli: string | undefined, marker: string | undefined
  if (realCli) {
    const dir = await mkdtemp(join(tmpdir(), 'proma-renew-cli-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    cli = join(dir, 't3'); marker = join(dir, 'revoked')
    await writeFile(cli, `#!${process.execPath}\nif (process.argv[4] === 'create') console.log(JSON.stringify({id:'fixture-pair-id',credential:'${pairingCode}',scopes:['orchestration:read','orchestration:operate']})); else await Bun.write(${JSON.stringify(marker)}, 'revoked');\n`, { mode: 0o700 })
  }
  const runner: T3Runner = async (_executable, args) => {
    if (mode === 'cli') throw new Error('argv/code leaked? ' + pairingCode)
    if (args[2] === 'create') {
      pairingCreates++
      expect(args).toEqual(['auth', 'pairing', 'create', '--ttl', '5m', '--scope', 'orchestration:read', '--scope', 'orchestration:operate', '--label', 'proma-t3-renew', '--json'])
      return { stdout: JSON.stringify({ id: 'fixture-pair-id', credential: pairingCode, scopes: ['orchestration:read', 'orchestration:operate'] }), stderr: '' }
    }
    pairingRevokes++
    return { stdout: 'removed', stderr: '' }
  }
  const renewal = createT3AuthRenewal({
    enabled: () => enabled,
    credential: () => credential,
    save: (previous, next) => { if (mode === 'save' || credential !== previous) return false; credential = next; saves++; return true },
    now: () => time,
    resolve: async () => cli ?? '/synthetic/t3',
    ...(realCli ? {} : { runner }),
    warn: message => warnings.push(message), info: message => infos.push(message),
  })
  return {
    renewal, warnings, infos, revoked, requests, marker,
    mode: (m: string) => { mode = m }, enable: (v: boolean) => { enabled = v }, advance: (ms: number) => { time += ms },
    credential: () => credential, setCredential: (v: McpOAuthCredential | undefined) => { credential = v },
    saves: () => saves, creates: () => pairingCreates, cleanups: () => pairingRevokes,
  }
}
test('expiry thresholds, no credential, unknown expiry and disabled switch', () => {
  const c = { accessToken: oldToken, expiresAt: 4 * DAY } as McpOAuthCredential
  expect(shouldRenewT3Auth(c, true, 0)).toBe(false)
  expect(shouldRenewT3Auth(c, true, DAY + 1)).toBe(true)
  expect(shouldRenewT3Auth(c, false, 2 * DAY)).toBe(false)
  expect(shouldRenewT3Auth(undefined, true, 0)).toBe(false)
  expect(shouldRenewT3Auth({ ...c, expiresAt: undefined }, true, 0)).toBe(false)
  expect(T3_AUTH_CHECK_INTERVAL).toBe(12 * 60 * 60 * 1000)
})
test('full local OAuth + actual fake CLI: state/PKCE, updated credential, old token and pairing cleanup, no sensitive logs', async () => {
  const h = await fixture(true)
  expect(await h.renewal.renew()).toBe(true)
  expect(h.credential()!.accessToken).toBe(newToken)
  expect(h.credential()!.clientId).toBe(clientId)
  expect(h.saves()).toBe(1)
  expect(h.revoked).toEqual([oldToken])
  expect(await readFile(h.marker!, 'utf8')).toBe('revoked')
  expect(h.warnings).toEqual([])
  for (const sensitive of [pairingCode, oldToken, newToken, clientId, authCode]) expect(h.infos.join()).not.toContain(sensitive)
})
test.each(['decision', 'token', 'cli', 'state', 'callback', 'redirect'])('%s failure keeps old credential and sanitizes logs', async mode => {
  const h = await fixture(); h.mode(mode)
  const before = h.credential()
  expect(await h.renewal.renew()).toBe(false)
  expect(h.credential()).toBe(before)
  expect(h.saves()).toBe(0)
  expect(h.warnings).toHaveLength(1)
  expect(h.cleanups()).toBe(mode === 'cli' ? 0 : 1)
  expect(h.requests).not.toContain('/forbidden')
  for (const sensitive of [pairingCode, oldToken, newToken, clientId, authCode]) expect(h.warnings.join()).not.toContain(sensitive)
})
test.each(['save', 'scope'])('%s rejects newly-issued token, revokes it, and preserves previous credential', async mode => {
  const h = await fixture(); h.mode(mode)
  expect(await h.renewal.renew()).toBe(false)
  expect(h.credential()!.accessToken).toBe(oldToken)
  expect(h.revoked).toEqual([newToken])
})
test('no auto first authorization, disabled setting, and >3 days skip; force renews a server-rejected unexpired token', async () => {
  const h = await fixture()
  const original = h.credential()!
  h.setCredential(undefined); expect(await h.renewal.renew(true)).toBe(false)
  h.setCredential({ ...original, expiresAt: 20 * DAY }); expect(await h.renewal.renew()).toBe(false)
  h.enable(false); expect(await h.renewal.renew(true)).toBe(false)
  expect(h.creates()).toBe(0)
  h.enable(true); expect(await h.renewal.renew(true)).toBe(true)
})
test('missing old client ID uses authorization-code-only DCR, never refresh grant', async () => {
  const h = await fixture(); h.setCredential({ ...h.credential()!, clientId: '' })
  expect(await h.renewal.renew()).toBe(true)
  expect(h.requests).toContain('/oauth/mcp/register')
})
test('same reason WARN deduplicates for 24h; imminent failure prompts manual authorization, successful renewal clears it', async () => {
  const h = await fixture(); h.mode('decision'); h.advance(1)
  expect(await h.renewal.renew()).toBe(false)
  expect(h.renewal.needsManualAuthorization()).toBe(true)
  expect(await h.renewal.renew()).toBe(false)
  expect(h.warnings).toHaveLength(1)
  h.advance(DAY)
  expect(await h.renewal.renew()).toBe(false)
  expect(h.warnings).toHaveLength(2)
  h.mode('valid'); expect(await h.renewal.renew()).toBe(true)
  expect(h.renewal.needsManualAuthorization()).toBe(false)
})
test('renewals are single-flight; old revoke failure only warns and does not roll back new credential', async () => {
  const h = await fixture(); h.mode('revoke')
  expect(await Promise.all([h.renewal.renew(), h.renewal.renew(true)])).toEqual([true, true])
  expect(h.creates()).toBe(1); expect(h.saves()).toBe(1)
  expect(h.credential()!.accessToken).toBe(newToken)
  expect(h.warnings[0]).toContain('revoke')
})
test('non-loopback, URL changes and non-T3 token endpoints fail before pairing issuance', async () => {
  for (const patch of [{ serverUrl: 'https://remote.invalid/mcp' }, { tokenEndpoint: 'http://localhost:1/other' }, { serverUrl: 'http://127.0.0.1:1/mcp?x=y' }]) {
    const h = await fixture(); h.setCredential({ ...h.credential()!, ...patch })
    expect(await h.renewal.renew()).toBe(false); expect(h.creates()).toBe(0)
  }
})

test('WARN timestamps survive controller restart without storing secrets', async () => {
  let persisted: Record<string, number> = {}, time = 10 * DAY
  const warnings: string[] = []
  const c = { provider: 't3', serverUrl: 'http://127.0.0.1:1/mcp', tokenEndpoint: 'http://127.0.0.1:1/oauth/mcp/token', accessToken: oldToken, clientId, expiresAt: time } as McpOAuthCredential
  const create = () => createT3AuthRenewal({
    credential: () => c, enabled: () => true, save: () => false, now: () => time,
    resolve: async () => { throw new Error('sensitive ' + oldToken) }, warn: s => warnings.push(s),
    warningState: { load: () => persisted, save: times => { persisted = times } },
  })
  await create().renew(); await create().renew()
  expect(warnings).toHaveLength(1)
  expect(persisted).toEqual({ cli: time })
  time += DAY; await create().renew(); expect(warnings).toHaveLength(2)
  expect(JSON.stringify(persisted)).not.toContain(oldToken)
})

import { normalizeT3McpUrl as normalizeForTest } from './personal-t3-auth-renew'
test('non-canonical t3 URL normalizes to the credential binding form', () => {
  expect(normalizeForTest('http://127.0.0.1:03773/mcp')).toBe(new URL('http://127.0.0.1:3773/mcp').toString())
  expect(normalizeForTest('http://LOCALHOST:3773/mcp')).toBe('http://localhost:3773/mcp')
})
