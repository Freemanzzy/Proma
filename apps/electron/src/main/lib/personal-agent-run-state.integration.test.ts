import { spawnSync } from 'node:child_process'
import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { AgentProviderAdapter, AgentSendInput, SDKMessage } from '@proma/shared'

if (process.env.PROMA_QUEUE_INTEGRATION_TEST_FILE !== import.meta.path) {
  test('desktop and Web Remote queue lifecycle integration (isolated synthetic runtime)', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], {
      env: { ...process.env, PROMA_QUEUE_INTEGRATION_TEST_FILE: import.meta.path },
      encoding: 'utf8', timeout: 60_000,
    })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 65_000)
} else {
  const home = mkdtempSync(join(os.tmpdir(), 'proma-queue-integration-'))
  process.env.HOME = home
  Object.defineProperty(process, 'resourcesPath', { value: home, configurable: true })
  delete process.env.PROMA_DEV_DATA_DIR_NAME
  delete process.env.PROMA_AGENT_RUNTIME
  mock.module('node:os', () => ({ ...os, homedir: () => home }))
  const wc = { isDestroyed: () => false, getURL: () => 'synthetic://renderer', send() {}, once() {} }
  mock.module('electron', () => ({
    app: { isPackaged: true, getPath: () => home, getAppPath: () => home, getVersion: () => '0.19.58', on() {}, whenReady: async () => {} },
    BrowserWindow: class { static getAllWindows() { return [] } },
    safeStorage: { isEncryptionAvailable: () => false },
    clipboard: {}, dialog: {}, nativeImage: {}, nativeTheme: {}, powerMonitor: {}, powerSaveBlocker: {}, screen: {}, shell: {},
    ipcMain: { handle() {}, on() {} }, Notification: class {}, MessageChannelMain: class {}, utilityProcess: {},
  }))
  mock.module('./agent-collaboration-tools', () => ({ registerCollaborationEventBus() {}, buildPiCollaborationTools: () => [] }))
  mock.module('./adapters/pi-builtin-tools', () => ({ buildPiBuiltinTools: async () => ({ tools: [], collaborationAvailable: false }) }))
  mock.module('./feishu-bridge-manager', () => ({ feishuBridgeManager: { hasSessionBinding: () => false } }))
  const live = new Set<string>()
  const stale = Object.assign(new Error('Agent session is not active'), { code: 'agent.query.not_active' })
  let finishCurrent: (() => void) | undefined
  let rejectInjection = true
  class SyntheticAdapter implements AgentProviderAdapter {
    async *query(): AsyncIterable<SDKMessage> {}
    getActiveSessionIds() { return [...live] }
    async sendQueuedMessage() { if (rejectInjection) throw stale }
    abort(sessionId: string) { live.delete(sessionId); finishCurrent?.() }
    dispose() { live.clear(); finishCurrent?.() }
  }
  mock.module('./adapters/pi-utility-adapter', () => ({ PiUtilityAdapter: SyntheticAdapter }))
  const service = await import('./agent-service')
  const { AgentOrchestrator } = await import('./agent-orchestrator')
  const { createAgentSession, getAgentSessionMessages } = await import('./agent-session-manager')
  const originalSend = AgentOrchestrator.prototype.sendMessage
  let owner: any
  let starts = 0
  let completes = 0
  const sendSpy = spyOn(AgentOrchestrator.prototype, 'sendMessage').mockImplementation(async function (this: any, input, callbacks) {
    // Only replace provider/preflight work. Admission, queue injection, stale release,
    // service routing, coordinator, snapshots and Stop are the actual production functions.
    owner = this
    starts++
    const generation = this.reserveRunGeneration(input.sessionId)
    this.activeSessions.set(input.sessionId, generation)
    this.activeSessionStartedAt.set(input.sessionId, Date.now())
    live.add(input.sessionId)
    await new Promise<void>(resolve => { finishCurrent = resolve })
    live.delete(input.sessionId)
    if (this.activeSessions.get(input.sessionId) === generation) this.activeSessions.delete(input.sessionId)
    completes++
    callbacks.onComplete([], { runGeneration: generation })
  })
  const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
  const newInput = () => {
    const session = createAgentSession('Synthetic long tool')
    return { sessionId: session.id, userMessage: 'original', channelId: 'synthetic-channel', modelId: 'synthetic-model' } as AgentSendInput
  }

  try {
    test.each(['terminal error', 'processing error', 'result drain timeout'])('%s closes the manual query iterator before publishing completion', async (failure) => {
      const channels = await import('./channel-manager')
      const proxySettings = await import('./proxy-settings-service')
      const channelSpy = spyOn(channels, 'getChannelById').mockReturnValue({ id: 'synthetic-channel', name: 'synthetic', provider: 'anthropic', baseUrl: 'https://synthetic.invalid', enabled: true } as any)
      const keySpy = spyOn(channels, 'decryptApiKey').mockReturnValue('synthetic-not-a-credential')
      const proxySpy = spyOn(proxySettings, 'getEffectiveProxyUrl').mockResolvedValue(undefined)
      let entered = false
      let closed = false
      let completedAfterClose = false
      let releaseDrain!: () => void
      const drain = new Promise<void>(resolve => { releaseDrain = resolve })
      const input = newInput()
      const adapter: AgentProviderAdapter = {
        async *query() {
          entered = true
          try {
            if (failure === 'result drain timeout') {
              yield { type: 'assistant', uuid: 'synthetic-visible', message: { content: [{ type: 'text', text: 'synthetic result' }] } } as unknown as SDKMessage
              yield { type: 'result', subtype: 'success' } as unknown as SDKMessage
              await drain
            } else {
              // Invalid content deliberately exercises the outer processing catch.
              yield (failure === 'processing error'
                ? { type: 'assistant', uuid: 'synthetic-malformed', message: {} }
                : { type: 'assistant', uuid: 'synthetic-eof', message: { content: [] }, error: { message: 'unexpected EOF', errorType: 'unknown_error' } }) as unknown as SDKMessage
              yield { type: 'result', subtype: 'error_during_execution' } as unknown as SDKMessage
            }
          } finally { closed = true }
        },
        abort() { releaseDrain() }, dispose() {}, getActiveSessionIds: () => entered && !closed ? [input.sessionId] : [],
      }
      const { AgentEventBus } = await import('./agent-event-bus')
      const orchestrator = new AgentOrchestrator(adapter, new AgentEventBus())
      try {
        await originalSend.call(orchestrator, input, { onError() {}, onComplete() { completedAfterClose = closed }, onTitleUpdated() {} })
        expect(entered).toBe(true)
        expect(closed).toBe(true)
        expect(completedAfterClose).toBe(true)
      } finally { releaseDrain(); proxySpy.mockRestore(); keySpy.mockRestore(); channelSpy.mockRestore() }
    })

    test('headless persistence acknowledgement is absent on append failure and present before later preflight failure', async () => {
      const manager = await import('./agent-session-manager')
      const input = newInput()
      const fakeSend = sendSpy.getMockImplementation()!
      sendSpy.mockImplementation(originalSend)
      let acknowledged = 0
      const errors: string[] = []
      const callbacks = { onUserMessagePersisted: () => { acknowledged++ }, onError: (e: string) => { errors.push(e) }, onComplete() {}, onTitleUpdated() {} }
      const appendSpy = spyOn(manager, 'appendSDKMessages').mockImplementation(() => { throw new Error('fixture cannot append notification') })
      try {
        // runAgentHeadless resolves normally even though the notification did not reach JSONL.
        await service.runAgentHeadless(input, callbacks)
        expect(acknowledged).toBe(0)
        expect(errors.some(e => e.includes('消息保存失败'))).toBe(true)
        expect(manager.getAgentSessionMessages(input.sessionId)).toEqual([])
        appendSpy.mockRestore()
        // The nonexistent fixture channel stops before any provider request, after JSONL acceptance.
        await service.runAgentHeadless(input, callbacks)
        expect(acknowledged).toBe(1)
        expect(errors.some(e => e.includes('渠道不存在'))).toBe(true)
        expect(manager.getAgentSessionMessages(input.sessionId).length).toBeGreaterThan(0)
      } finally { appendSpy.mockRestore(); sendSpy.mockImplementation(fakeSend) }
    })

    for (const source of ['desktop', 'web-remote'] as const) {
      test(`${source}: long tool + stale queue rejection preserves busy state and queues instead of parallel start`, async () => {
        const input = newInput()
        const run = service.runAgent(input, wc as any)
        await tick()
        const before = starts
        rejectInjection = true
        const result = await service.submitOrEnqueueAgentMessage({ ...input, userMessage: 'new input', queueMessageId: `${source}-follow-up`, dispatch: 'now' }, wc as any)
        expect(result.disposition).toBe('queued')
        expect(starts).toBe(before)
        expect(service.isAgentSessionActive(input.sessionId)).toBe(true)
        expect(service.listActiveAgentSessionSnapshots().some(s => s.sessionId === input.sessionId)).toBe(true)
        expect(() => service.reserveAgentSessionStart(input.sessionId)).toThrow('会话正在启动或运行中')
        const errors: string[] = []
        const messageCount = getAgentSessionMessages(input.sessionId).length
        await originalSend.call(owner, input, { onError: e => errors.push(e), onComplete() {}, onTitleUpdated() {} })
        expect(errors).toHaveLength(1)
        expect(getAgentSessionMessages(input.sessionId)).toHaveLength(messageCount)
        expect(service.listQueuedAgentMessages(input.sessionId)).toHaveLength(1)
        finishCurrent?.(); await run; await tick()
        expect(starts).toBe(before + 1)
        finishCurrent?.(); await tick()
        service.clearAgentQueuedMessages(input.sessionId)
      })
    }

    test('legacy desktop queue rejection cannot clear a live run; successful injection remains on the original run', async () => {
      const input = newInput()
      const run = service.runAgent(input, wc as any); await tick()
      const before = starts
      rejectInjection = true
      await expect(service.queueAgentMessage({ ...input, uuid: 'legacy-rejected' }, wc as any)).rejects.toThrow('Agent session is not active')
      expect(service.isAgentSessionActive(input.sessionId)).toBe(true)
      rejectInjection = false
      const result = await service.submitOrEnqueueAgentMessage({ ...input, userMessage: 'accepted follow-up', queueMessageId: 'accepted-follow-up', dispatch: 'now' }, wc as any)
      expect(result.disposition).toBe('injected')
      expect(starts).toBe(before)
      finishCurrent?.(); await run
    })

    test('confirmed dead runtime releases the stale slot and dispatches deferred work', async () => {
      const input = newInput()
      const run = service.runAgent(input, wc as any); await tick()
      const before = starts
      // The runtime is gone but its completion callback has not yet reached the service.
      live.delete(input.sessionId)
      const finishOld = finishCurrent
      rejectInjection = true
      const result = await service.submitOrEnqueueAgentMessage({ ...input, queueMessageId: 'after-crash', dispatch: 'now' }, wc as any)
      expect(result.disposition).toBe('started')
      await tick()
      expect(starts).toBe(before + 1)
      finishOld?.(); await run; await tick()
      expect(service.isAgentSessionActive(input.sessionId)).toBe(true)
      finishCurrent?.(); await tick()
      service.clearAgentQueuedMessages(input.sessionId)
    })

    test('runtime-only orphan remains visible/busy and Stop reaches it even without the orchestrator slot', async () => {
      const input = newInput()
      const run = service.runAgent(input, wc as any); await tick()
      owner.activeSessions.delete(input.sessionId)
      expect(service.isAgentSessionActive(input.sessionId)).toBe(true)
      expect(service.listActiveAgentSessionSnapshots().some(s => s.sessionId === input.sessionId)).toBe(true)
      expect(() => service.reserveAgentSessionStart(input.sessionId)).toThrow('会话正在启动或运行中')
      await service.stopAgent(input.sessionId)
      await run
      expect(service.isAgentSessionActive(input.sessionId)).toBe(false)
      expect(live.has(input.sessionId)).toBe(false)
    })
  } finally {
    // Tests execute after module evaluation; defer cleanup until Bun has run them.
    const { afterAll } = await import('bun:test')
    afterAll(() => { sendSpy.mockRestore(); rmSync(home, { recursive: true, force: true }) })
  }
}
