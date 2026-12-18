import { afterEach, describe, expect, test } from 'bun:test'
import { createPersonalT3StopSync, formatT3StopFeedback, interruptT3Thread, isT3InterruptSchema, isT3StopSessionAllowed, type T3StopDependencies, type T3StopOutcome } from './personal-t3-stop-sync'
import { createPersonalT3WatchController, type T3WatchState, type T3Thread } from './personal-t3-watch'

const thread = (id: string): T3Thread => ({ threadId: id, title: 'fixture', status: 'running', activeRunId: 'fixture-run', runCount: 1, pendingRequestCount: 0, archived: false })
const cleanup: Array<() => unknown> = []
afterEach(() => { for (const f of cleanup.splice(0)) f() })
export function fakeMcp(mode: 'ok' | '401' | 'schema' | 'timeout' | 'error' | 'real' = 'ok') {
  const calls: string[] = []
  const args: any[] = []
  const methods: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (mode === '401' || request.headers.get('Authorization') !== 'Bearer synthetic-stop-token') return new Response('Unauthorized', { status: 401 })
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const body = await request.json() as any
    methods.push(body.method)
    if (body.id === undefined) return new Response(null, { status: 202 })
    if (mode === 'timeout' && body.method === 'tools/list') await new Promise(resolve => setTimeout(resolve, 150))
    let result: any
    if (body.method === 'initialize') result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    else if (body.method === 'tools/list') result = { tools: [{ name: 't3_thread_interrupt', inputSchema: { type: 'object', properties: mode === 'schema' ? { taskId: { type: 'string' } } : mode === 'real' ? { environmentId: { type: 'string' }, threadId: { type: 'string' }, runId: { type: 'string' }, reason: { type: 'string' }, stop: { type: 'boolean' }, clientRequestId: { type: 'string' } } : { threadId: { type: 'string' } }, required: [mode === 'schema' ? 'taskId' : 'threadId'] } }] }
    else if (body.method === 'tools/call') { calls.push(body.params.arguments.threadId); args.push(body.params.arguments); result = { content: [{ type: 'text', text: 'fixture-only' }], isError: mode === 'error' } }
    else return new Response(null, { status: 400 })
    return Response.json({ jsonrpc: '2.0', id: body.id, result })
  } })
  return { calls, args, methods, connection: { url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: 'Bearer synthetic-stop-token' } }, close: () => server.stop(true) }
}
function harness(overrides: Partial<T3StopDependencies> = {}) {
  const outcomes: T3StopOutcome[][] = []
  const calls: string[] = []
  let taken = 0
  const d: T3StopDependencies = { enabled: () => true, allowed: () => true, take: async () => { taken++; return ['mcp:mine'] }, query: async id => ({ kind: 'thread', thread: thread(id) }), connection: async () => ({ url: 'http://localhost/mcp', headers: {} }), interrupt: async (_c, id) => { calls.push(id); return 'interrupted' }, feedback: (_id, o) => outcomes.push(o), ...overrides }
  return { stop: createPersonalT3StopSync(d), calls, outcomes, taken: () => taken }
}
describe('T3 stop synchronization', () => {
  test('normal completion/error/shutdown/programmatic stop do not trigger', async () => {
    const h = harness(); await h.stop('s1', false)
    expect(h.taken()).toBe(0); expect(h.calls).toEqual([])
  })
  test.each(['confined', 'read-only', 'automation', 'delegated', 'missing-session'])('ineligible %s is skipped', async () => {
    const h = harness({ allowed: () => false }); await h.stop('s1', true)
    expect(h.taken()).toBe(0); expect(h.outcomes).toEqual([])
  })
  test('actual session eligibility excludes restricted workspaces, automation and delegated sessions', () => {
    const base = { workspaceId: 'fixture' }
    expect(isT3StopSessionAllowed(base, {})).toBe(true)
    expect(isT3StopSessionAllowed(base, { externalAccess: 'read-write' })).toBe(true)
    for (const externalAccess of ['confined', 'read-only', 'unknown']) expect(isT3StopSessionAllowed(base, { externalAccess })).toBe(false)
    for (const change of [{ archived: true }, { sourceAutomationId: 'auto' }, { parentSessionId: 'parent' }, { sourceDelegationId: 'delegation' }]) expect(isT3StopSessionAllowed({ ...base, ...change }, {})).toBe(false)
    expect(isT3StopSessionAllowed(undefined, {})).toBe(false)
    expect(isT3StopSessionAllowed(base, undefined)).toBe(false)
  })
  test('disabled feature never queries or takes registrations', async () => {
    const h = harness({ enabled: () => false }); await h.stop('s1', true); expect(h.taken()).toBe(0)
  })
  test.each(['idle', 'missing', 'archived'])('%s thread is not interrupted', async mode => {
    const h = harness({ query: async id => mode === 'missing' ? { kind: 'missing' } : { kind: 'thread', thread: { ...thread(id), archived: mode === 'archived', status: 'completed', activeRunId: null } } }); await h.stop('s1', true)
    expect(h.calls).toEqual([]); expect(h.outcomes).toEqual([['idle']])
  })
  test.each(['not-configured', 'reauthorize', 'timeout', 'offline'] as const)('%s is reported and does not escape Stop', async outcome => {
    const h = harness({ connection: async () => outcome }); await h.stop('s1', true)
    expect(h.outcomes).toEqual([[outcome]]); expect(h.calls).toEqual([]); expect(h.taken()).toBe(1)
  })
  test('query failure reports offline, expired credentials report reauthorize', async () => {
    const h = harness({ query: async () => { throw new Error('T3 unavailable') } }); await h.stop('s1', true)
    expect(h.outcomes).toEqual([['offline']])
    const a = harness({ connection: async () => { throw new Error('MCP OAuth 凭据已过期，请重新授权') } }); await a.stop('s1', true)
    expect(a.outcomes).toEqual([['reauthorize']])
  })
  test('Stop is deduplicated while in flight and permission is rechecked after query', async () => {
    let release!: () => void
    const h = harness({ query: async id => { await new Promise<void>(r => { release = r }); return { kind: 'thread', thread: thread(id) } } })
    const one = h.stop('s1', true), two = h.stop('s1', true)
    await new Promise(r => setTimeout(r, 1)); expect(h.taken()).toBe(1); release(); await Promise.all([one, two]); expect(h.calls).toEqual(['mcp:mine'])
    let allowed = true
    const restricted = harness({ allowed: () => allowed, query: async id => { allowed = false; return { kind: 'thread', thread: thread(id) } } })
    await restricted.stop('s1', true); expect(restricted.calls).toEqual([])
  })
  test('detaches only this session, cancels pending notices and invalidates in-flight polling/add', async () => {
    let state: T3WatchState | undefined
    const cancelled: string[] = []
    const notices: string[] = []
    let pending = false
    let release: (() => void) | undefined
    let blocked = false
    const watch = createPersonalT3WatchController({ enabled: () => true, allowed: () => true, load: async () => undefined, save: async s => { state = s }, notify: n => notices.push(n.id), cancelNotice: id => cancelled.push(id), query: async id => {
      if (blocked) await new Promise<void>(resolve => { release = resolve })
      return { kind: 'thread', thread: { ...thread(id), pendingRequestCount: pending ? 1 : 0 } }
    } })
    cleanup.push(() => watch.stop())
    await watch.action('s1', { action: 'add', threadIds: ['mcp:mine'] }); await watch.action('s2', { action: 'add', threadIds: ['mcp:other'] })
    pending = true; await watch.tick(); expect(state?.notices).toHaveLength(2)
    const h = harness({ take: id => watch.takeForUserStop(id) }); await h.stop('s1', true)
    expect(h.calls).toEqual(['mcp:mine']); expect(cancelled).toEqual([notices[0]!]); expect(state?.watches.map(w => w.threadId)).toEqual(['mcp:other'])
    expect(state?.notices.map(n => n.sessionId)).toEqual(['s2'])
    blocked = true
    const add = watch.action('s1', { action: 'add', threadIds: ['mcp:late'] })
    await new Promise(r => setTimeout(r, 1)); await watch.takeForUserStop('s1'); release?.()
    await expect(add).rejects.toThrow('正在停止')
    blocked = false; await watch.tick(); expect(state?.notices.some(n => n.sessionId === 's1')).toBe(false)
  })
  test('origin-window result callback fires once, never for no watches or duplicate Stop', async () => {
    const reports: T3StopOutcome[][] = []
    let release!: () => void
    const h = harness({ query: async id => { await new Promise<void>(r => { release = r }); return { kind: 'thread', thread: thread(id) } } })
    const one = h.stop('s1', true, r => reports.push(r)), two = h.stop('s1', true, r => reports.push(r))
    await new Promise(r => setTimeout(r, 1)); release(); await Promise.all([one, two])
    expect(reports).toEqual([['interrupted']])
    const empty = harness({ take: async () => [] }); await empty.stop('s1', true, r => reports.push(r))
    expect(reports).toHaveLength(1)
  })
  test('feedback includes actionable failure labels and never starts a model', () => {
    const s = formatT3StopFeedback(['interrupted', 'interrupted', 'reauthorize', 'not-configured', 'offline'])
    expect(s).toContain('成功中断 2 个'); expect(s).toContain('重新授权'); expect(s).toContain('未配置'); expect(s).toContain('T3 未运行')
  })
})
describe('local OAuth-protected MCP integration', () => {
  test.each([['ok', 'interrupted'], ['401', 'reauthorize'], ['schema', 'schema-mismatch'], ['timeout', 'timeout'], ['error', 'failed']] as const)('%s fake server → %s', async (mode, expected) => {
    const mcp = fakeMcp(mode); cleanup.push(mcp.close)
    expect(await interruptT3Thread(mcp.connection, 'mcp:mine', mode === 'timeout' ? 40 : 1000)).toBe(expected)
    expect(mcp.calls).toEqual(['ok', 'error'].includes(mode) ? ['mcp:mine'] : [])
    if (mode === 'ok') expect(mcp.methods).toContain('tools/list')
  })
  test('real T3 shape calls interrupt with Stop-button semantics', async () => {
    const mcp = fakeMcp('real'); cleanup.push(mcp.close)
    expect(await interruptT3Thread(mcp.connection, 'mcp:mine', 1000)).toBe('interrupted')
    expect(mcp.args).toEqual([{ threadId: 'mcp:mine', stop: true }])
  })
  test('waiting thread (background task, no activeRunId) is still stopped', async () => {
    const h = harness({ query: async id => ({ kind: 'thread', thread: { ...thread(id), status: 'waiting', activeRunId: null } }) })
    await h.stop('s1', true)
    expect(h.calls).toEqual(['mcp:mine'])
  })
  test('idle/completed thread is not interrupted', async () => {
    const h = harness({ query: async id => ({ kind: 'thread', thread: { ...thread(id), status: 'idle', activeRunId: null } }) })
    await h.stop('s1', true)
    expect(h.calls).toEqual([])
  })
  test('permission revoked during tools/list prevents the call', async () => {
    const mcp = fakeMcp(); cleanup.push(mcp.close)
    expect(await interruptT3Thread(mcp.connection, 'mcp:mine', 1000, () => false)).toBe('failed')
    expect(mcp.calls).toEqual([])
  })
  test('refuses a schema with extra required arguments/composition', () => {
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId', 'force'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { type: 'number' } }, required: ['threadId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', oneOf: [], properties: { threadId: { type: 'string' } }, required: ['threadId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { type: 'string' } } })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { anyOf: [{ type: 'number' }, { type: 'object' }] } }, required: ['threadId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: 'not-a-schema' }, required: ['threadId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: {} }, required: ['threadId'] })).toBe(false)
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { type: 'string', anyOf: [{ type: 'number' }] } }, required: ['threadId'] })).toBe(false)
  })
  test('accepts the real T3 v0.1.16 interrupt shape and prefers Stop-button semantics', () => {
    const real = { type: 'object', properties: {
      environmentId: { type: 'string', description: 'Linked environment to act in.' },
      threadId: { type: 'string', pattern: '^\\S' }, runId: { type: 'string' },
      reason: { type: 'string', maxLength: 2000 }, stop: { type: 'boolean' }, clientRequestId: { type: 'string' },
    }, required: ['threadId'], additionalProperties: false }
    expect(isT3InterruptSchema(real)).toBe('stop')
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] })).toBe('interrupt')
    expect(isT3InterruptSchema({ type: 'object', properties: { threadId: { $ref: '#/$defs/ThreadId' }, stop: { type: 'boolean' } }, required: ['threadId'] })).toBe('stop')
  })
})

describe('Stop OAuth auto-renewal', () => {
  test('MCP 401 renews once, obtains fresh headers and retries interrupt successfully', async () => {
    const mcp = fakeMcp(); cleanup.push(mcp.close)
    let renewed = false, renewals = 0, connections = 0
    const h = harness({
      connection: async () => { connections++; return { ...mcp.connection, headers: { Authorization: renewed ? 'Bearer synthetic-stop-token' : 'Bearer expired-synthetic-token' } } },
      interrupt: (c, id) => interruptT3Thread(c, id, 1000),
      renew: async () => { renewals++; renewed = true; return true },
    })
    await h.stop('s1', true)
    expect(renewals).toBe(1); expect(connections).toBe(2)
    expect(h.outcomes).toEqual([['interrupted']]); expect(mcp.calls).toEqual(['mcp:mine'])
  })
  test('expired credential renews before first interrupt; repeated 401 never loops renewal', async () => {
    let renewals = 0
    const h = harness({ connection: async () => { throw new Error('凭据已过期') }, renew: async () => { renewals++; return true } })
    await h.stop('s1', true)
    expect(renewals).toBe(1); expect(h.outcomes).toEqual([['reauthorize']])
  })
  test('renewal failure and near-expiry warning produce the actionable manual fallback', async () => {
    const h = harness({ connection: async () => 'reauthorize', renew: async () => false, authWarning: () => true })
    await h.stop('s1', true)
    expect(h.outcomes).toEqual([['reauthorize', 'renew-failed']])
    expect(formatT3StopFeedback(h.outcomes[0]!)).toContain('T3 授权即将/已经过期，自动续约失败，请在 t3 卡片手动授权')
    expect(formatT3StopFeedback(h.outcomes[0]!)).not.toContain('default')
  })
  test('next successful Stop still warns when earlier background renewal failed near expiry', async () => {
    const h = harness({ authWarning: () => true })
    await h.stop('s1', true)
    expect(h.outcomes).toEqual([['interrupted', 'renew-failed']])
  })
})
