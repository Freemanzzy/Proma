import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile, chmod, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersonalT3WatchController, formatT3Notice, formatT3WakeMessage, T3_WATCH_DESCRIPTION, type T3Notice, type T3Thread, type T3WatchDependencies, type T3WatchState } from './personal-t3-watch'
import { createT3WatchStorage, isT3WorkspaceAllowed, queryT3Thread, readT3WatchEnabled, resolveT3Executable, type T3Runner } from './personal-t3-watch-io'
import { createPersonalDelegationWakeController } from './personal-delegation-wake'
import { buildPersonalT3WatchTools } from './adapters/personal-t3-watch-tools'

const delay = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
const running = (id = 'mcp:test-1'): T3Thread => ({ threadId: id, title: `Title ${id}`, status: 'running', activeRunId: 'run:1', runCount: 1, pendingRequestCount: 0, archived: false, branch: 't3/test', worktreePath: '/tmp/t3-test' })
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
async function temp() { const dir = await mkdtemp(join(tmpdir(), 'proma-t3-')); cleanup.push(() => rm(dir, { recursive: true, force: true })); return dir }
function harness(overrides: Partial<T3WatchDependencies> = {}) {
  let enabled = true
  let allowed = true
  let time = 100
  let thread = running()
  let missing = false
  let error = false
  let state: T3WatchState | undefined
  let queries = 0
  const notices: T3Notice[] = []
  const logs: string[] = []
  const controller = createPersonalT3WatchController({
    enabled: () => enabled, allowed: () => allowed,
    now: () => time,
    query: async id => { queries++; if (error) throw new Error('offline'); return missing ? { kind: 'missing' } : { kind: 'thread', thread: { ...thread, threadId: id } } },
    load: async () => undefined, save: async s => { state = structuredClone(s) },
    notify: n => notices.push(n), log: s => logs.push(s), intervalMs: 100_000,
    ...overrides,
  })
  cleanup.push(() => controller.stop())
  return { controller, notices, logs, setEnabled: (v: boolean) => { enabled = v }, setAllowed: (v: boolean) => { allowed = v }, setTime: (v: number) => { time = v }, setThread: (v: Partial<T3Thread>) => { thread = { ...thread, ...v } }, setMissing: () => { missing = true }, setError: (v = true) => { error = v }, state: () => state, queries: () => queries }
}
const add = (h: ReturnType<typeof harness>, threadIds = ['mcp:test-1'], sessionId = 'session-1', note?: string) => h.controller.action(sessionId, { action: 'add', threadIds, note })

describe('T3 watch state machine', () => {
  it('add returns while task is running; list/cancel are scoped to current session', async () => {
    const h = harness()
    await add(h, ['mcp:test-1'], 'session-1', '核对测试')
    expect(h.queries()).toBe(1)
    expect(h.notices).toHaveLength(0)
    expect(await h.controller.action('session-2', { action: 'list' })).toEqual([])
    const result = await h.controller.action('session-1', { action: 'list' }) as any[]
    expect(result[0]).toMatchObject({ threadId: 'mcp:test-1', note: '核对测试', addedAt: 100 })
    await h.controller.action('session-2', { action: 'cancel', threadIds: ['mcp:test-1'] })
    expect((await h.controller.action('session-1', { action: 'list' }) as any[])).toHaveLength(1)
    await h.controller.action('session-1', { action: 'cancel', threadIds: ['mcp:test-1'] })
    expect(h.state()?.watches).toEqual([])
  })
  it('rejects invalid IDs, array shape, note, action and the per-session limit', async () => {
    const h = harness()
    for (const threadIds of [undefined, [], ['../x'], ['-bad'], ['x;touch'], ['a b'], ['x'.repeat(161)], [123]]) {
      await expect(h.controller.action('session-1', { action: 'add', threadIds })).rejects.toThrow('threadIds')
    }
    await expect(add(h, undefined, undefined, 'x'.repeat(201))).rejects.toThrow('note')
    await expect(add(h, undefined, undefined, 'x\ny')).rejects.toThrow('note')
    await expect(h.controller.action('session-1', { action: 'other' })).rejects.toThrow('action')
    await add(h, Array.from({ length: 10 }, (_, i) => `mcp:${i}`))
    await expect(add(h, ['mcp:extra'])).rejects.toThrow('最多')
    await add(h, ['mcp:0'])
    expect(h.state()?.watches).toHaveLength(10)
    await add(h, ['mcp:extra'], 'session-2')
  })
  it('add checks existence and rejects a missing thread before persisting registration', async () => {
    const h = harness(); h.setMissing()
    await expect(add(h)).rejects.toThrow('不存在')
    expect(h.state()).toBeUndefined()
    expect(h.notices).toEqual([])
  })
  it('waiting/queued/starting (no activeRunId) keep watching; idle and unknown-vs-settled are classified', async () => {
    const h = harness(); await add(h)
    for (const status of ['waiting', 'queued', 'starting', 'preparing', 'some-future-status']) {
      h.setThread({ status, activeRunId: null }); await h.controller.tick()
    }
    expect(h.notices).toEqual([])
    h.setThread({ status: 'idle', activeRunId: null }); await h.controller.tick()
    expect(h.notices.map(n => n.kind)).toEqual(['stopped'])
  })
  it('running → completed is notified once with status, title, run count and locations', async () => {
    const h = harness(); await add(h)
    h.setThread({ status: 'completed', activeRunId: null, runCount: 3 })
    await h.controller.tick(); await h.controller.tick()
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]?.kind).toBe('stopped')
    expect(h.state()?.watches).toEqual([])
    const line = formatT3Notice(h.notices[0]!)
    for (const text of ['Title', 'mcp:test-1', 'status=completed', 'runCount=3', 't3/test', '/tmp/t3-test']) expect(line).toContain(text)
  })
  it('does not treat a non-running status with an active run as stopped', async () => {
    const h = harness(); await add(h)
    h.setThread({ status: 'starting' })
    await h.controller.tick()
    expect(h.notices).toEqual([])
    h.setThread({ activeRunId: null })
    await h.controller.tick()
    expect(h.notices).toEqual([])
    h.setThread({ status: 'completed' })
    await h.controller.tick()
    expect(h.notices[0]?.kind).toBe('stopped')
  })
  it('already completed at registration notifies without waiting for the timer', async () => {
    const h = harness(); h.setThread({ status: 'completed', activeRunId: null })
    await add(h)
    expect(h.notices[0]?.kind).toBe('stopped')
  })
  it('只在出现新问题时通知，不因排序、移除、查询失败或重启重报', async () => {
    const storage = createT3WatchStorage(join(await temp(), 'questions.json'))
    const h = harness(storage)
    h.setThread({ pendingRequestCount: 2, pendingQuestionRequestIds: ['A', 'B'] })
    await add(h)
    expect(h.notices).toHaveLength(1)
    await h.controller.acknowledge(h.notices.map(n => n.id))
    h.controller.stop()

    const resumed = harness(storage)
    resumed.setThread({ pendingRequestCount: 2, pendingQuestionRequestIds: ['B', 'A'] })
    await resumed.controller.tick()
    resumed.setThread({ pendingRequestCount: 1, pendingQuestionRequestIds: ['B'] })
    await resumed.controller.tick()
    resumed.setError(); await resumed.controller.tick(); resumed.setError(false)
    resumed.setThread({ pendingQuestionRequestIds: undefined }); await resumed.controller.tick()
    resumed.setThread({ pendingQuestionRequestIds: ['B'] }); await resumed.controller.tick()
    expect(resumed.notices).toEqual([])
    resumed.setThread({ pendingRequestCount: 2, pendingQuestionRequestIds: ['B', 'C'] })
    await resumed.controller.tick(); await resumed.controller.tick()
    expect(resumed.notices.map(n => n.kind)).toEqual(['pending'])
    resumed.setThread({ pendingRequestCount: 0, pendingQuestionRequestIds: undefined })
    await resumed.controller.tick()
    expect((await storage.load() as T3WatchState).watches[0]?.pendingQuestionRequestIds).toBeUndefined()
  })
  it('pending 0 → 1 notifies once per edge and continues until stopped', async () => {
    const h = harness(); await add(h)
    h.setThread({ pendingRequestCount: 1 })
    await h.controller.tick(); await h.controller.tick()
    expect(h.notices.map(n => n.kind)).toEqual(['pending'])
    expect(h.state()?.watches).toHaveLength(1)
    h.setThread({ pendingRequestCount: 0 }); await h.controller.tick()
    h.setThread({ pendingRequestCount: 2 }); await h.controller.tick()
    expect(h.notices.map(n => n.kind)).toEqual(['pending', 'pending'])
    h.setThread({ status: 'completed', activeRunId: null, pendingRequestCount: 0 }); await h.controller.tick()
    expect(h.notices.map(n => n.kind)).toEqual(['pending', 'pending', 'stopped'])
  })
  for (const kind of ['missing', 'archived', 'timeout'] as const) it(`${kind}: notify once and remove`, async () => {
    const h = harness(); await add(h)
    if (kind === 'missing') h.setMissing()
    if (kind === 'archived') h.setThread({ archived: true })
    if (kind === 'timeout') h.setTime(100 + 12 * 60 * 60 * 1000)
    await h.controller.tick(); await h.controller.tick()
    expect(h.notices.map(n => n.kind)).toEqual([kind])
    expect(h.state()?.watches).toEqual([])
  })
  it('query failures never notify and only warn after repeated failures, without per-tick spam', async () => {
    const h = harness(); await add(h); h.setError()
    for (let i = 0; i < 8; i++) await h.controller.tick()
    expect(h.notices).toEqual([])
    expect(h.logs.filter(x => x.includes('query-failed'))).toHaveLength(1)
    expect(h.state()?.watches).toHaveLength(1)
    h.setError(false); h.setThread({ status: 'failed', activeRunId: null }); await h.controller.tick()
    expect(h.notices[0]?.kind).toBe('stopped')
  })
  it('disabled skips registration, timer queries and notifications', async () => {
    const h = harness(); h.setEnabled(false)
    await expect(add(h)).rejects.toThrow('不支持')
    await h.controller.start(); await h.controller.tick()
    expect(h.queries()).toBe(0)
    h.setEnabled(true); await add(h); h.setEnabled(false)
    h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick()
    expect(h.notices).toEqual([])
  })
  it('unavailable, archived, stopped or restricted sessions drop watches without waking', async () => {
    const h = harness(); await add(h); h.setAllowed(false)
    await expect(add(h)).rejects.toThrow('不支持')
    await h.controller.tick()
    expect(h.state()?.watches).toEqual([])
    expect(h.notices).toEqual([])
    expect(h.logs).toContain('drop unavailable-session')
  })
  it('permission is rechecked when an in-flight query returns', async () => {
    const h = harness({ query: async id => { h.setAllowed(false); return { kind: 'thread', thread: running(id) } } })
    await expect(add(h)).rejects.toThrow('不支持')
    expect(h.state()).toBeUndefined()
  })
  it('cancel during an in-flight tick cannot resurrect a watch or emit a notice', async () => {
    let resolve!: (value: any) => void
    let blocking = false
    const h = harness({ query: async id => blocking ? new Promise(r => { resolve = r }) : { kind: 'thread', thread: running(id) } })
    await add(h); blocking = true
    const tick = h.controller.tick(); await delay(1)
    await h.controller.action('session-1', { action: 'cancel', threadIds: ['mcp:test-1'] })
    resolve({ kind: 'thread', thread: { ...running(), status: 'completed', activeRunId: null } }); await tick
    expect(h.notices).toEqual([])
    expect(h.state()?.watches).toEqual([])
  })
  it('does not emit uncommitted notices; retries durable outbox after a persistence failure', async () => {
    let broken = false
    const h = harness({ save: async () => { if (broken) throw new Error('disk full') } })
    await add(h); broken = true
    h.setThread({ status: 'completed', activeRunId: null }); await expect(h.controller.tick()).rejects.toThrow()
    expect(h.notices).toEqual([])
    broken = false; await h.controller.tick()
    expect(h.notices).toHaveLength(1)
  })
  it('restores watches and pending edge across restart; persists notices until acknowledged', async () => {
    const storage = createT3WatchStorage(join(await temp(), 'watches.json'))
    const first = harness(storage); await add(first)
    first.setThread({ pendingRequestCount: 1 }); await first.controller.tick()
    first.controller.stop()
    const second = harness(storage); second.setThread({ pendingRequestCount: 1 })
    await second.controller.start(); await delay(5)
    expect(second.notices.map(n => n.kind)).toEqual(['pending']) // replay outbox, no second edge
    await second.controller.acknowledge(second.notices.map(n => n.id))
    expect((await storage.load() as T3WatchState).notices).toEqual([])
    expect((await storage.load() as T3WatchState).watches[0]?.pending).toBe(true)
    second.setThread({ status: 'completed', activeRunId: null }); await second.controller.tick()
    expect(second.notices.map(n => n.kind)).toEqual(['pending', 'stopped'])
  })
  it('acknowledgement persistence failure is retried while idle without redelivery', async () => {
    let disk: T3WatchState | undefined
    let broken = false
    const storage = { load: async () => structuredClone(disk), save: async (state: T3WatchState) => { if (broken) throw new Error('fixture disk full'); disk = structuredClone(state) } }
    const h = harness(storage); await add(h)
    h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick()
    broken = true
    await expect(h.controller.acknowledge(h.notices.map(n => n.id))).rejects.toThrow('disk full')
    expect(disk?.notices).toHaveLength(1)
    broken = false; await h.controller.tick()
    expect(disk?.watches).toEqual([])
    expect(disk?.notices).toEqual([])
    expect(h.notices).toHaveLength(1)
    const restarted = harness(storage); await restarted.controller.start(); await delay(5)
    expect(restarted.notices).toEqual([])
  })
  for (const raw of [null, false, 0, 'text', []]) it(`rejects non-object persisted state ${JSON.stringify(raw)} without replacing it`, async () => {
    const path = join(await temp(), 'watches.json')
    const before = JSON.stringify(raw); await writeFile(path, before)
    const h = harness(createT3WatchStorage(path))
    await expect(h.controller.start()).rejects.toThrow('损坏')
    await expect(add(h)).rejects.toThrow('损坏')
    expect(await readFile(path, 'utf8')).toBe(before)
  })
  it('corrupt persistence is fail-closed and never overwritten', async () => {
    let saves = 0
    const h = harness({ load: async () => ({ version: 77 }), save: async () => { saves++ } })
    await expect(add(h)).rejects.toThrow('损坏')
    expect(saves).toBe(0)
  })
})

describe('T3 wake integration', () => {
  function integration() {
    let busy = false
    let meta: any = { channelId: 'fixture', modelId: 'fixture-model', workspaceId: 'fixture-workspace' }
    const calls: any[] = []
    const logs: string[] = []
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => meta, isBusy: () => busy,
      runAgentHeadless: async (input, callbacks) => { calls.push({ input, callbacks }) },
      formatMessage: records => formatT3WakeMessage(records.map(r => r.title)),
      coalesceMs: 8, pollMs: 4, log: line => logs.push(line),
    })
    cleanup.push(() => wake.dispose())
    const h = harness({ notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: '' }), cancelNotice: id => wake.markConsumed([id]) })
    return { ...h, calls, logs, setBusy: (v: boolean) => { busy = v }, setMeta: (v: any) => { meta = v } }
  }
  it('queues while session busy, coalesces two threads, then wakes once as external/bridge', async () => {
    const h = integration(); h.setBusy(true)
    await add(h, ['mcp:a', 'mcp:b'])
    h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick()
    await delay(18); expect(h.calls).toEqual([])
    h.setBusy(false); await delay(18)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].input.userMessage).toContain('【T3 回报·自动通知】')
    expect(h.calls[0].input.userMessage).toContain('mcp:a')
    expect(h.calls[0].input.userMessage).toContain('mcp:b')
    expect(h.calls[0].input.triggeredBy).toBe('external')
    expect(h.calls[0].callbacks.source).toBe('bridge')
  })
  it('T3 opt-in rate limit defers rather than drops, and can still wait for busy sessions', async () => {
    let busy = false
    const calls: unknown[] = []
    const wake = createPersonalDelegationWakeController({ enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => busy, runAgentHeadless: async input => { calls.push(input) }, coalesceMs: 2, pollMs: 2, maxPerHour: 1, windowMs: 55, deferWhenRateLimited: true, log: () => {} })
    cleanup.push(() => wake.dispose())
    const notify = (id: string) => wake.notifyFinished({ delegationId: id, parentSessionId: 's', title: id, status: 'completed', channelId: 'fixture' })
    notify('first'); await delay(10)
    notify('second'); await delay(10)
    expect(calls).toHaveLength(1)
    busy = true; await delay(60)
    expect(calls).toHaveLength(1)
    busy = false; await delay(10)
    expect(calls).toHaveLength(2)
  })
  for (const mode of ['before-persist', 'model-error', 'throw-after-persist'] as const) it(`delivery confirmation distinguishes ${mode} from successful notification persistence`, async () => {
    const reasons: string[] = []
    let attempt = 0
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      requireDeliveryConfirmation: true,
      runAgentHeadless: async (_input, callbacks) => {
        attempt++
        if (mode !== 'before-persist' || attempt > 1) callbacks.onUserMessagePersisted?.()
        callbacks.onError('fixture error (headless still resolves normally)')
        if (mode === 'throw-after-persist') throw new Error('fixture post-persist failure')
      },
      onSettled: (records, reason) => { reasons.push(reason); const ids = records.map(r => r.delegationId); if (reason === 'not-delivered' || reason === 'start-error') h.controller.retry(ids); else void h.controller.acknowledge(ids) },
      coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    const h = harness({ notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: 'fixture' }) })
    await add(h); h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick(); await delay(10)
    expect(attempt).toBe(1)
    if (mode === 'before-persist') {
      expect(reasons).toEqual(['not-delivered'])
      expect(h.state()?.notices).toHaveLength(1)
      await h.controller.tick(); await delay(10)
      expect(attempt).toBe(2)
      expect(reasons).toEqual(['not-delivered', 'delivered'])
    } else expect(reasons).toEqual(['delivered'])
    expect(h.state()?.notices).toEqual([])
  })
  it('a thrown headless start retains durable notice and retries on the next monitor tick', async () => {
    let starts = 0
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      runAgentHeadless: async () => { if (++starts === 1) throw new Error('fixture start failure') },
      onSettled: (records, reason) => { const ids = records.map(r => r.delegationId); if (reason === 'start-error') h.controller.retry(ids); else void h.controller.acknowledge(ids) },
      coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    const h = harness({ notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: 'fixture' }) })
    await add(h); h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick(); await delay(10)
    expect(starts).toBe(1)
    expect(h.state()?.notices).toHaveLength(1)
    await h.controller.tick(); await delay(10)
    expect(starts).toBe(2)
    expect(h.state()?.notices).toEqual([])
  })
  it('Stop during dequeued T3 startup cancels delivery in the wrapper, without starting a run', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(r => { release = r })
    const started = new Promise<void>(r => { entered = r })
    let persisted = 0, runs = 0
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      cancelConsumedBeforeDelivery: true, requireDeliveryConfirmation: true,
      runAgentHeadless: async (_input, callbacks) => {
        entered(); await gate
        // Same cancellation contract as the dynamic-import wrapper in T3 service.
        if (callbacks.isCancelled?.()) return
        runs++; persisted++; callbacks.onUserMessagePersisted?.()
      },
      onSettled: (records, reason) => { const ids = records.map(r => r.delegationId); if (reason === 'not-delivered') h.controller.retry(ids); else void h.controller.acknowledge(ids) },
      coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    const h = harness({ notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: 'fixture', status: n.kind, channelId: 'fixture' }), cancelNotice: id => wake.markConsumed([id]) })
    await add(h); h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick()
    await started
    await h.controller.takeForUserStop('session-1')
    release(); await delay(10); await h.controller.tick(); await delay(10)
    expect(runs).toBe(0); expect(persisted).toBe(0); expect(h.state()?.notices).toEqual([])
  })
  it('T3 cancellation immediately before runAgentHeadless prevents invoking the wrapper', async () => {
    let calls = 0
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      cancelConsumedBeforeDelivery: true,
      formatMessage: records => { wake.markConsumed(records.map(r => r.delegationId)); return 'fixture' },
      runAgentHeadless: async () => { calls++ }, coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    wake.notifyFinished({ delegationId: 'notice', parentSessionId: 'session-1', title: 'fixture', status: 'stopped', channelId: 'fixture' })
    await delay(10); expect(calls).toBe(0)
  })
  it('a received persistence receipt remains delivered even if Stop consumes the notice later', async () => {
    const reasons: string[] = []
    let cancelled: boolean | undefined
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      cancelConsumedBeforeDelivery: true, requireDeliveryConfirmation: true,
      runAgentHeadless: async (_input, callbacks) => {
        callbacks.onUserMessagePersisted?.()
        wake.markConsumed(['delivered'])
        cancelled = callbacks.isCancelled?.()
      }, onSettled: (_records, reason) => reasons.push(reason), coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    wake.notifyFinished({ delegationId: 'delivered', parentSessionId: 'session-1', title: 'fixture', status: 'stopped', channelId: 'fixture' })
    await delay(10); expect(cancelled).toBe(false); expect(reasons).toEqual(['delivered'])
  })
  it('default collaboration delivery does not acquire T3 consumed-cancellation semantics', async () => {
    let cancelled: boolean | undefined
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      runAgentHeadless: async (_input, callbacks) => { wake.markConsumed(['delegation']); cancelled = callbacks.isCancelled?.() },
      coalesceMs: 2, log: () => {},
    })
    cleanup.push(() => wake.dispose())
    wake.notifyFinished({ delegationId: 'delegation', parentSessionId: 'session-1', title: 'fixture', status: 'completed', channelId: 'fixture' })
    await delay(10); expect(cancelled).toBe(false)
  })
  it('cancel also cancels an already queued notice', async () => {
    const h = integration(); h.setBusy(true); await add(h)
    h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick()
    await h.controller.action('session-1', { action: 'cancel', threadIds: ['mcp:test-1'] })
    h.setBusy(false); await delay()
    expect(h.calls).toEqual([])
  })
  for (const [name, meta] of [['deleted', undefined], ['archived', { channelId: 'fixture', archived: true }], ['stopped', { channelId: 'fixture', stoppedByUser: true }]] as const) it(`drops ${name} session notice and logs`, async () => {
    const h = integration(); await add(h); h.setMeta(meta)
    h.setThread({ status: 'completed', activeRunId: null }); await h.controller.tick(); await delay()
    expect(h.calls).toEqual([])
    expect(h.logs.some(x => /missing-or-archived|stopped/.test(x))).toBe(true)
  })
})

describe('T3 IO and Pi tool boundaries', () => {
  it('tool description instructs registration followed by ending the turn; runtime guard rechecks enabled', async () => {
    let enabled = true
    const calls: unknown[] = []
    const sdk = { defineTool: (x: unknown) => x } as any
    const actions = { enabled: () => enabled, action: async (input: unknown) => { calls.push(input); return { registered: ['mcp:1'] } } }
    const [tool] = buildPersonalT3WatchTools(sdk, actions)
    expect(tool?.name).toBe('t3_watch')
    expect(tool?.description).toContain('派发 T3 后调用本工具，然后结束本轮')
    expect(T3_WATCH_DESCRIPTION).toContain('不要用 sleep')
    await tool!.execute('id', { action: 'add', threadIds: ['mcp:1'] }, undefined as any, undefined as any, undefined as any)
    expect(calls).toHaveLength(1)
    enabled = false
    expect(buildPersonalT3WatchTools(sdk, actions)).toEqual([])
    await expect(tool!.execute('id', { action: 'list' }, undefined as any, undefined as any, undefined as any)).rejects.toThrow('不支持')
  })
  it('confined, read-only, missing and unknown workspaces do not register tools', () => {
    for (const workspace of [undefined, { externalAccess: 'confined' }, { externalAccess: 'read-only' }, { externalAccess: 'unknown' }]) {
      expect(isT3WorkspaceAllowed(workspace)).toBe(false)
      expect(buildPersonalT3WatchTools({ defineTool: (x: unknown) => x } as any, { enabled: () => isT3WorkspaceAllowed(workspace), action: async () => {} })).toEqual([])
    }
    expect(isT3WorkspaceAllowed({})).toBe(true)
    expect(isT3WorkspaceAllowed({ externalAccess: 'read-write' })).toBe(true)
  })
  it('settings defaults on, false off, invalid primary fails closed without fallback or writes', async () => {
    const path = join(await temp(), 'personal-settings.json')
    expect(readT3WatchEnabled(path)).toBe(true)
    await writeFile(path, '{"t3Watch":false}')
    expect(readT3WatchEnabled(path)).toBe(false)
    await writeFile(path, '{"t3Watch":true}')
    expect(readT3WatchEnabled(path)).toBe(true)
    await writeFile(path, 'broken'); await writeFile(`${path}.bak`, '{"t3Watch":true}')
    expect(readT3WatchEnabled(path)).toBe(false)
    expect(await readFile(path, 'utf8')).toBe('broken')
  })
  it('resolves PATH absolute entries and GUI home fallback, ignoring relative PATH entries', async () => {
    const dir = await temp()
    const bin = join(dir, 't3'); await writeFile(bin, '#!/bin/sh\nexit 0\n'); await chmod(bin, 0o700)
    expect(await resolveT3Executable(dir, '/nonexistent-home')).toBe(bin)
    const home = await temp()
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(home, '.local', 'bin'), { recursive: true })
    const fallback = join(home, '.local', 'bin', 't3'); await writeFile(fallback, '#!/bin/sh\n'); await chmod(fallback, 0o700)
    expect(await resolveT3Executable('.:relative:/nonexistent', home)).toBe(fallback)
    await expect(resolveT3Executable('/nonexistent', '/nonexistent-home')).rejects.toThrow('未找到')
  })
  it('uses execFile arguments, bounded output and 20-second timeout; projects away messages', async () => {
    const calls: unknown[][] = []
    const runner: T3Runner = async (...args) => { calls.push(args); return { stdout: JSON.stringify({ thread: running(), messages: ['do not persist'], error: null }), stderr: '' } }
    const result = await queryT3Thread('mcp:test-1', { runner, resolve: async () => '/tmp/fake-t3' })
    expect(calls[0]).toEqual(['/tmp/fake-t3', ['thread', 'show', 'mcp:test-1', '--json'], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }])
    expect(result).not.toHaveProperty('messages')
    expect(result.kind).toBe('thread')
    await expect(queryT3Thread('a;touch', { runner })).rejects.toThrow('无效')
    expect(calls).toHaveLength(1)
  })
  it('recognizes only definitive missing response; failures, null thread, mismatched IDs are not completion', async () => {
    const query = (stdout: unknown) => queryT3Thread('mcp:test-1', { resolve: async () => '/tmp/t3', runner: async () => ({ stdout: JSON.stringify(stdout), stderr: '' }) })
    await expect(query({ thread: null, error: null })).rejects.toThrow('格式')
    await expect(query({ thread: running('other'), error: null })).rejects.toThrow('格式')
    expect(await query({ error: 'Thread mcp:test-1 not found' })).toEqual({ kind: 'missing' })
    const failure = (error: unknown) => queryT3Thread('mcp:test-1', { resolve: async () => '/tmp/t3', runner: async () => { throw error } })
    expect(await failure({ code: 1, stderr: 'Thread mcp:test-1 is no longer available. Details' })).toEqual({ kind: 'missing' })
    await expect(failure({ code: 'ENOENT' })).rejects.toThrow('查询失败')
    await expect(failure({ code: 1, killed: true, stderr: 'Thread mcp:test-1 is no longer available.' })).rejects.toThrow('查询失败')
  })
  it('同一 run 连问三次：每次只看到一个待答请求，仍分别唤醒，最后正常收口', async () => {
    let thread = running()
    const messages: string[] = []
    const wake = createPersonalDelegationWakeController({
      enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false,
      requireDeliveryConfirmation: true, coalesceMs: 2, log: () => {},
      runAgentHeadless: async (input, callbacks) => { messages.push(input.userMessage); callbacks.onUserMessagePersisted?.() },
      formatMessage: records => formatT3WakeMessage(records.map(r => r.title)),
      onSettled: records => { void h.controller.acknowledge(records.map(r => r.delegationId)) },
    })
    cleanup.push(() => wake.dispose())
    const h = harness({
      query: id => queryT3Thread(id, { resolve: async () => '/fixture/t3', runner: async () => ({
        stdout: JSON.stringify({ thread, messages: [{ text: 'private' }], error: null }), stderr: '',
      }) }),
      notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: '' }),
    })
    await add(h)
    for (const [i, id] of ['q1', 'q2', 'q3'].entries()) {
      thread = { ...running(), pendingRequestCount: 1, pendingQuestionRequestIds: [id] }
      await h.controller.tick(); await delay(); await h.controller.tick()
      expect(messages).toHaveLength(i + 1)
      expect(messages[i]).toContain('在等回答')
      expect(h.state()?.notices).toEqual([])
      expect(JSON.stringify(h.state())).not.toContain('private')
    }
    thread = { ...running(), status: 'completed', activeRunId: null }
    await h.controller.tick(); await delay()
    expect(messages).toHaveLength(4)
    expect(messages[3]).toContain('已停下')
    expect(messages[3]).toContain('重新用 t3_watch add 登记')
    expect(h.state()?.watches).toEqual([])
  })
  it('real fake executable goes running → completed and emits one merged wake, without any model request', async () => {
    const dir = await temp()
    const binary = join(dir, 't3')
    const payload = join(dir, 'state.json')
    await writeFile(binary, `#!/bin/sh\n[ "$1" = thread ] && [ "$2" = show ] && [ "$4" = --json ] || exit 3\ncat '${payload}'\n`)
    await chmod(binary, 0o700)
    await writeFile(payload, JSON.stringify({ thread: running(), error: null }))
    const calls: unknown[] = []
    const wake = createPersonalDelegationWakeController({ enabled: () => true, getParentSession: () => ({ channelId: 'fixture' }), isBusy: () => false, runAgentHeadless: async input => { calls.push(input) }, coalesceMs: 2, log: () => {}, formatMessage: records => formatT3WakeMessage(records.map(r => r.title)) })
    cleanup.push(() => wake.dispose())
    const h = harness({ query: id => queryT3Thread(id, { resolve: async () => resolveT3Executable(dir, '/none') }), notify: n => wake.notifyFinished({ delegationId: n.id, parentSessionId: n.sessionId, title: formatT3Notice(n), status: n.kind, channelId: 'fixture' }) })
    await add(h)
    await writeFile(payload, JSON.stringify({ thread: { ...running(), status: 'completed', activeRunId: null }, error: null }))
    await h.controller.tick(); await delay()
    expect(calls).toHaveLength(1)
    expect((calls[0] as any).userMessage).toContain('status=completed')
  })
  it('storage writes atomically as 0600 and restores exact state', async () => {
    const path = join(await temp(), 'data', 'watch.json')
    const storage = createT3WatchStorage(path)
    const state: T3WatchState = { version: 1, watches: [], notices: [] }
    await storage.save(state)
    expect(await storage.load()).toEqual(state)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await readFile(path, 'utf8')).not.toContain('messages')
  })
})
