import { createHash, randomBytes } from 'node:crypto'
import type { McpOAuthCredential } from './mcp-oauth-service'
import { isPersonalOAuthLoopback, requirePersonalOAuthUrl } from './personal-mcp-loopback-oauth'
import { execT3, resolveT3Executable, type T3Runner } from './personal-t3-watch-io'

const DAY = 24 * 60 * 60 * 1000
export const T3_AUTH_CHECK_INTERVAL = 12 * 60 * 60 * 1000
const SCOPES = ['orchestration:read', 'orchestration:operate']
const REASONS = ['configuration', 'cli', 'approval', 'decision', 'state', 'token', 'save', 'revoke', 'pairing-cleanup', 'timeout'] as const
type Reason = typeof REASONS[number]
class RenewalError extends Error { constructor(readonly reason: Reason) { super(reason) } }
export function shouldRenewT3Auth(credential: McpOAuthCredential | undefined, enabled: boolean, now = Date.now()): boolean {
  return enabled && !!credential?.accessToken && Number.isFinite(credential.expiresAt) && credential.expiresAt! - now < 3 * DAY
}
export interface T3AuthRenewDependencies {
  enabled: () => boolean
  /** Returns only an existing, URL-bound default:t3 OAuth credential. Never starts first authorization. */
  credential: () => McpOAuthCredential | undefined
  /** Compare-and-swap: a concurrent manual authorization, removal or URL change must win. */
  save: (previous: McpOAuthCredential, next: McpOAuthCredential) => boolean
  warn: (message: string) => void
  info?: (message: string) => void
  now?: () => number
  resolve?: () => Promise<string>
  runner?: T3Runner
  fetch?: typeof fetch
  warningState?: { load: () => unknown; save: (times: Record<string, number>) => void }
}
/** T3-specific auth-code renewal; no browser, cookies, refresh grant or automatic first authorization. */
export function createT3AuthRenewal(d: T3AuthRenewDependencies) {
  const now = d.now ?? Date.now
  const warnings = new Map<Reason, number>()
  try {
    const times = d.warningState?.load() as Record<string, unknown> | undefined
    if (times && typeof times === 'object' && !Array.isArray(times)) {
      for (const reason of REASONS) if (typeof times[reason] === 'number' && Number.isFinite(times[reason]) && times[reason]! <= now()) warnings.set(reason, times[reason] as number)
    }
  } catch { /* Diagnostic state is optional and never repairs or replaces credentials. */ }
  let failedToken: string | undefined
  let inFlight: Promise<boolean> | undefined
  const warn = (reason: Reason) => {
    const previous = warnings.get(reason)
    if (previous !== undefined && now() - previous < DAY) return
    warnings.set(reason, now())
    try { d.warningState?.save(Object.fromEntries(warnings)) } catch { /* In-memory deduplication remains effective. */ }
    // Deliberately never stringify errors, response bodies, argv, URLs or credentials.
    d.warn(`T3 自动续约失败（${reason}）；保留原凭据，请在 t3 卡片手动授权`)
  }
  async function renew(force = false): Promise<boolean> {
    if (!d.enabled()) return false
    if (inFlight) return inFlight
    let previous: McpOAuthCredential | undefined
    try { previous = d.credential() } catch { warn('configuration'); return false }
    if (!previous?.accessToken || (!force && !shouldRenewT3Auth(previous, true, now()))) return false
    const credential = previous
    inFlight = (async () => {
      const abort = new AbortController()
      // Leave three seconds for revocation/CLI cleanup within the fifteen-second renewal budget.
      const timer = setTimeout(() => abort.abort(), 12_000)
      let pairing: { id: string; credential: string } | undefined
      let binary: string | undefined
      let issued: string | undefined
      let saved = false
      const server = credential.serverUrl
      function endpoint(path: string) {
        if (!isPersonalOAuthLoopback(server) || new URL(server).pathname !== '/mcp' || new URL(server).search || new URL(server).hash) throw new RenewalError('configuration')
        return requirePersonalOAuthUrl(new URL(path, server).toString(), 'T3 renewal', server)
      }
      const request = async (path: string, reason: Reason, body: Record<string, unknown> | URLSearchParams): Promise<any> => {
        try {
          const response = await (d.fetch ?? fetch)(endpoint(path), {
            method: 'POST', redirect: 'error', credentials: 'omit', signal: abort.signal,
            headers: { 'Content-Type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json', Accept: 'application/json' },
            body: body instanceof URLSearchParams ? body : JSON.stringify(body),
          })
          if (!response.ok) throw new RenewalError(reason)
          const reader = response.body?.getReader()
          if (!reader) throw new RenewalError(reason)
          const chunks: Uint8Array[] = []
          let size = 0
          try {
            while (true) {
              const part = await reader.read()
              if (part.done) break
              size += part.value.byteLength
              if (size > 64 * 1024) throw new RenewalError(reason)
              chunks.push(part.value)
            }
          } finally { await reader.cancel().catch(() => {}) }
          return JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch (e) { throw new RenewalError(abort.signal.aborted ? 'timeout' : e instanceof RenewalError ? e.reason : reason) }
      }
      const revoke = async (token: string) => {
        try {
          const response = await (d.fetch ?? fetch)(endpoint('/oauth/mcp/revoke'), {
            method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(1500),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token, token_type_hint: 'access_token' }),
          })
          if (!response.ok) warn('revoke')
        } catch { warn('revoke') }
      }
      try {
        endpoint('/oauth/mcp/approval') // Validate before issuing any pairing credential.
        if (credential.clientSecret || credential.refreshToken || !isPersonalOAuthLoopback(credential.tokenEndpoint)
          || credential.tokenEndpoint !== endpoint('/oauth/mcp/token')) throw new RenewalError('configuration')
        try {
          binary = await (d.resolve ?? resolveT3Executable)()
          const result = await (d.runner ?? execT3)(binary, ['auth', 'pairing', 'create', '--ttl', '5m', '--scope', SCOPES[0]!, '--scope', SCOPES[1]!, '--label', 'proma-t3-renew', '--json'], { timeout: 3000, maxBuffer: 64 * 1024, encoding: 'utf8' })
          const parsed = JSON.parse(result.stdout)
          // Capture the ID even on a changed/invalid schema so cleanup can still revoke it.
          if (typeof parsed?.id === 'string' && /^[\w-]{1,160}$/.test(parsed.id)) pairing = { id: parsed.id, credential: '' }
          if (!pairing || typeof parsed.credential !== 'string' || !/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(parsed.credential)
            || !Array.isArray(parsed.scopes) || parsed.scopes.length !== 2 || !SCOPES.every(s => parsed.scopes.includes(s))) throw new RenewalError('cli')
          pairing.credential = parsed.credential
        } catch { throw new RenewalError('cli') }
        if (abort.signal.aborted) throw new RenewalError('timeout')
        const redirectUri = 'http://127.0.0.1:49152/callback'
        // T3 ignores only the port when matching registered HTTP loopback callbacks (v0.1.16).
        let clientId = credential.clientId
        if (!clientId) {
          const registration = await request('/oauth/mcp/register', 'configuration', {
            client_name: 'Proma', application_type: 'native', redirect_uris: [redirectUri],
            grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none',
          })
          if (typeof registration.client_id !== 'string' || !registration.client_id) throw new RenewalError('configuration')
          clientId = registration.client_id
        }
        const verifier = randomBytes(48).toString('base64url')
        const state = randomBytes(32).toString('base64url')
        const authorization = {
          response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state, resource: server,
        }
        const approval = await request('/oauth/mcp/approval', 'approval', authorization)
        if (typeof approval?.clientName !== 'string' || typeof approval.redirectHost !== 'string' || typeof approval.environmentHost !== 'string' || approval.redirectTo) throw new RenewalError('approval')
        // Supervised's protocol value is approval-required, not the UI label "supervised".
        const decision = await request('/oauth/mcp/decision', 'decision', { authorization, decision: { _tag: 'pairing-code', access: 'approval-required', code: pairing.credential } })
        let redirect: URL
        try { redirect = new URL(decision.redirectTo) } catch { throw new RenewalError('state') }
        const callback = new URL(redirectUri)
        if (redirect.origin !== callback.origin || redirect.pathname !== callback.pathname || redirect.username || redirect.password || redirect.hash
          || redirect.searchParams.getAll('state').length !== 1 || redirect.searchParams.get('state') !== state
          || redirect.searchParams.get('iss') !== new URL(server).origin || redirect.searchParams.has('error')
          || redirect.searchParams.getAll('code').length !== 1 || !redirect.searchParams.get('code')) throw new RenewalError('state')
        const token = await request('/oauth/mcp/token', 'token', new URLSearchParams({
          grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
          code: redirect.searchParams.get('code')!, code_verifier: verifier, resource: server,
        }))
        if (typeof token?.access_token === 'string' && token.access_token) issued = token.access_token
        const scopes = typeof token?.scope === 'string' ? token.scope.split(/\s+/) : []
        if (!issued || issued === credential.accessToken || token.token_type !== 'Bearer' || !Number.isFinite(token.expires_in) || token.expires_in <= 0
          || scopes.length !== 2 || !SCOPES.every(s => scopes.includes(s)) || token.refresh_token) throw new RenewalError('token')
        if (abort.signal.aborted) throw new RenewalError('timeout')
        const next: McpOAuthCredential = { ...credential, clientId, accessToken: issued, resource: server, expiresAt: now() + token.expires_in * 1000 }
        if (!d.enabled() || !d.save(credential, next)) throw new RenewalError('save')
        saved = true
        failedToken = undefined
        d.info?.('T3 Supervised 授权已自动续约（仅 orchestration:read/operate）')
        return true
      } catch (error) {
        failedToken = credential.accessToken
        warn(error instanceof RenewalError ? error.reason : 'save')
        return false
      } finally {
        clearTimeout(timer)
        // Revoke only after atomic encrypted persistence; on failure discard any newly-issued token.
        if (issued && issued !== credential.accessToken) await revoke(saved ? credential.accessToken : issued)
        if (pairing && binary) {
          try { await (d.runner ?? execT3)(binary, ['auth', 'pairing', 'revoke', pairing.id], { timeout: 1500, maxBuffer: 16 * 1024, encoding: 'utf8' }) }
          catch { warn('pairing-cleanup') }
        }
      }
    })().finally(() => { inFlight = undefined })
    return inFlight
  }
  return {
    renew,
    needsManualAuthorization(): boolean {
      try {
        const c = d.credential()
        return d.enabled() && !!c && c.accessToken === failedToken && Number.isFinite(c.expiresAt) && c.expiresAt! - now() < DAY
      } catch { return false }
    },
  }
}

/** 与 mcp-oauth-service 凭据绑定相同的规范化（例如 `:03773` → `:3773`）。 */
export function normalizeT3McpUrl(url: string): string {
  return new URL(url).toString()
}
