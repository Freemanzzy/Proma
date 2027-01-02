import { describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDeclaredWebRemoteChannels, getWebRemoteChannelPolicy, policySummary, WEB_REMOTE_CHANNEL_POLICY } from './channel-policy'

const fakeMainWindow = { webContents: { send: () => true } }
mock.module('../../main-window-store', () => ({
  getMainWindow: () => fakeMainWindow,
}))
mock.module('../../personal-session-usage', () => ({
  getPersonalSessionUsage: async (_sessionId: string, options?: { childAllowed?: (id: string) => boolean }) => ({ children: options?.childAllowed?.('session-2-valid') ? { requests: 1 } : null }),
}))

const { WebRemoteIpcBridge, getWebRemoteMetricsSnapshot, slimWebRemoteSessionMeta, splitUtf8BufferAtBoundaries, isReconstructibleStreamDelta, serializeBackpressureMetricsSummary, EVENT_BACKPRESSURE_BYTES, EVENT_RESYNC_LOW_WATER_BYTES } = await import('./web-remote-ipc')

class FakeWebSocket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  connectionId = ''
  sent: string[] = []
  send(payload: string): void { this.sent.push(payload) }
}

function client(bridge: InstanceType<typeof WebRemoteIpcBridge>, source: { src: 'shim' | 'other'; page?: string } = { src: 'other' }): FakeWebSocket {
  const ws = new FakeWebSocket()
  ws.connectionId = bridge.attachWebSocket(ws as never, 'device-1', source)
  ws.sent = []
  return ws
}

async function invoke(ws: FakeWebSocket, channel: string, args: unknown[] = [], extra: Record<string, unknown> = {}): Promise<any> {
  const before = ws.sent.length
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'invoke', id: `id-${before}`, channel, args, ...extra })))
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
    const response = ws.sent.slice(before).map((item) => JSON.parse(item)).find((item) => item.type === 'response')
    if (response) return response
  }
  throw new Error(`没有收到 ${channel} 响应`)
}

describe('Web Remote full-ui security policy', () => {
  test('backpressure summary log row stays under 300 characters with the longest event channel', () => {
    const row = serializeBackpressureMetricsSummary('a'.repeat(24), {
      bufferedAmountPeak: 20_000_000,
      backpressureDroppedEvents: 1_234_567,
      resyncCount: 1_234,
      streamCompleteCount: 123,
      eventBytesByChannel: {
        'agent:session-metadata-changed': 20_000_000,
        'agent:stream:event': 18_000_000,
        'agent:stream:complete': 15_000_000,
        'chat:stream:chunk': 10_000_000,
        'unmapped-long-channel-name': 1,
      },
    })
    const parsed = JSON.parse(row)
    expect(Object.keys(parsed)).toEqual(['connectionId', 'bufferedAmountPeak', 'backpressureDroppedEvents', 'resyncCount', 'scN', 'v', 'eventBytesTop2'])
    expect(parsed.scN).toBe(123)
    expect(parsed.eventBytesTop2).toEqual([
      ['smc', 20_000_000],
      ['se', 18_000_000],
    ])
    expect(`[INFO] scope=Web Remote 计量 ${row}`.length).toBeLessThanOrEqual(300)
    const unknownRow = JSON.parse(serializeBackpressureMetricsSummary('a'.repeat(24), {
      bufferedAmountPeak: 0, backpressureDroppedEvents: 0, resyncCount: 0, streamCompleteCount: 0,
      eventBytesByChannel: { 'unmapped-long-channel-name': 1 },
    }))
    expect(unknownRow.eventBytesTop2).toEqual([['unmapped-long-channel-name', 1]])
  })

  test('only reconstructible stream delta channels are eligible for backpressure drops', () => {
    expect(isReconstructibleStreamDelta('chat:stream:chunk', { delta: 'x' })).toBe(true)
    expect(isReconstructibleStreamDelta('agent:stream:event', { payload: { kind: 'sdk_delta' } })).toBe(true)
    expect(isReconstructibleStreamDelta('agent:stream:event', { event: { type: 'text_delta' } })).toBe(true)
    expect(isReconstructibleStreamDelta('agent:stream:event', { payload: { kind: 'sdk_message' } })).toBe(false)
    expect(isReconstructibleStreamDelta('agent:stream:event', { payload: { kind: 'proma_event' } })).toBe(false)
    expect(isReconstructibleStreamDelta('agent:stream:complete', { sessionId: 's-1' })).toBe(false)
  })

  test('UTF-8 text chunk boundaries preserve CJK and emoji without replacement', () => {
    const source = '边界中文🙂🚀'.repeat(50_000)
    const chunks = splitUtf8BufferAtBoundaries(Buffer.from(source, 'utf8'), 180 * 1024)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const parts = chunks.map((chunk) => decoder.decode(chunk))
    const frames = parts.map((data, seq) => JSON.stringify({ type: 'chunk', seq, total: parts.length, data }))
    expect(parts.length).toBeGreaterThan(1)
    expect(frames.map((frame) => JSON.parse(frame).data).join('')).toBe(source)
    expect(chunks.every((chunk) => chunk.byteLength <= 180 * 1024)).toBe(true)
  })
  const resolvers = {
    getSessionMeta: (id: string) => ['s-1', 'session-1-valid'].includes(id) ? { workspaceId: 'ws-1' } : ['s-2', 'session-2-valid'].includes(id) ? { workspaceId: 'ws-2' } : undefined,
    listWorkspaces: () => [{ id: 'ws-1', slug: 'one' }, { id: 'ws-2', slug: 'two' }],
  }

  test('ping 帧立即返回 pong，不经过通道分级', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge)
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'ping', id: 'ping-1' })))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(ws.sent.map((item) => JSON.parse(item))).toContainEqual({ type: 'pong', id: 'ping-1' })
  })

  test('登记通道 100% 有分级，未知通道不在白名单', () => {
    expect(getDeclaredWebRemoteChannels().every((channel) => !!getWebRemoteChannelPolicy(channel))).toBe(true)
    expect(getWebRemoteChannelPolicy('not-registered')).toBeUndefined()
    expect(getWebRemoteChannelPolicy('agent:get-sdk-messages-window')).toMatchObject({ level: 'denied', scope: 'none' })
    expect(getWebRemoteChannelPolicy('agent:log-history-load-timing')).toMatchObject({ level: 'denied', scope: 'none' })
    for (const channel of ['personal-computer-use:get', 'personal-computer-use:update', 'personal-computer-use:changed']) {
      expect(getWebRemoteChannelPolicy(channel)).toEqual({ level: 'denied', scope: 'none', rationale: expect.any(String) })
    }
    expect(policySummary().denied).toBeGreaterThan(0)
  })

  test('新建会话仅允许指定授权工作区，不要求不存在的 sessionId', async () => {
    expect(getWebRemoteChannelPolicy('agent:create-session')).toMatchObject({ level: 'session', scope: 'workspace' })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:create-session', async (_event, _title, _channelId, workspaceId) => ({ id: 'new-session', workspaceId }))
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:create-session', ['web-remote-harness', undefined, 'ws-1'])).value.workspaceId).toBe('ws-1')
    expect((await invoke(ws, 'agent:create-session', ['web-remote-harness', undefined, 'ws-2'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:create-session', ['web-remote-harness'])).error.denied).toBe(true)
  })

  test('AskUser/ExitPlan 响应按 requestId 解析 session 范围，pending 快照按工作区过滤', async () => {
    expect(getWebRemoteChannelPolicy('agent:ask-user:respond')?.scope).toBe('session')
    expect(getWebRemoteChannelPolicy('agent:exit-plan-mode:respond')?.scope).toBe('session')
    expect(getWebRemoteChannelPolicy('agent:get-pending-requests')?.level).toBe('read')
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, {
      ...resolvers,
      getInteractionSessionId: (requestId) => requestId === 'ask-1' ? 's-1' : requestId === 'plan-2' ? 's-2' : undefined,
    })
    bridge.registerInvoke('agent:ask-user:respond', async () => ({ answered: true }))
    bridge.registerInvoke('agent:exit-plan-mode:respond', async () => ({ approved: true }))
    bridge.registerInvoke('agent:get-pending-requests', async () => ({
      permissions: [{ requestId: 'p-1', sessionId: 's-1' }, { requestId: 'p-2', sessionId: 's-2' }],
      askUsers: [{ requestId: 'ask-1', sessionId: 's-1' }, { requestId: 'ask-2', sessionId: 's-2' }],
      exitPlans: [{ requestId: 'plan-1', sessionId: 's-1' }, { requestId: 'plan-2', sessionId: 's-2' }],
    }))
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:ask-user:respond', [{ requestId: 'ask-1' }])).ok).toBe(true)
    expect((await invoke(ws, 'agent:exit-plan-mode:respond', [{ requestId: 'plan-2' }])).error.denied).toBe(true)
    const pending = (await invoke(ws, 'agent:get-pending-requests')).value
    expect(pending.permissions).toHaveLength(1)
    expect(pending.askUsers).toHaveLength(1)
    expect(pending.exitPlans).toHaveLength(1)
    expect(pending.exitPlans[0].sessionId).toBe('s-1')
  })

  test('手机访问桌面管理 IPC 全部显式分级为 denied', () => {
    for (const channel of ['web-remote:admin-get', 'web-remote:admin-save', 'web-remote:admin-pair', 'web-remote:admin-revoke', 'web-remote:admin-push-test', 'web-remote:admin-push-delete']) {
      expect(getWebRemoteChannelPolicy(channel)).toMatchObject({ level: 'denied', scope: 'none' })
    }
  })

  test('批量恢复队列逐个过滤未授权会话并拒绝无效/超长数组', async () => {
    expect(getWebRemoteChannelPolicy('agent:get-queued-messages-batch')).toMatchObject({ level: 'read', scope: 'none' })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:get-queued-messages-batch', async (_event, ids) => Object.fromEntries((ids as string[]).map((id) => [id, [{ input: { queueMessageId: `q-${id}` }, queuedAt: 1 }]])))
    const ws = client(bridge)
    const mixed = await invoke(ws, 'agent:get-queued-messages-batch', [['s-1', 's-2']])
    expect(mixed.value).toEqual({ 's-1': [{ input: { queueMessageId: 'q-s-1' }, queuedAt: 1 }] })
    expect((await invoke(ws, 'agent:get-queued-messages-batch', ['not-an-array'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-queued-messages-batch', [Array.from({ length: 201 }, (_, index) => `s-${index}`)])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-queued-messages-batch', [['s-1', '']])).error.denied).toBe(true)
  })

  test('历史媒体只读通道显式为 session scope 并拒绝未授权会话', async () => {
    expect(getWebRemoteChannelPolicy('web-remote:get-history-media')).toMatchObject({ level: 'read', scope: 'session' })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('web-remote:get-history-media', async (_event, input) => ({ text: (input as { sessionId: string }).sessionId }))
    const ws = client(bridge)
    expect((await invoke(ws, 'web-remote:get-history-media', [{ sessionId: 's-1' }])).value.text).toBe('s-1')
    expect((await invoke(ws, 'web-remote:get-history-media', [{ sessionId: 's-2' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'web-remote:get-history-media', [{ sessionId: 'missing' }])).error.denied).toBe(true)
  })

  test('默认拒绝、denied 通道和 session/workspace 越权均生效', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:get-sdk-messages', async () => ['ok'])
    bridge.registerInvoke('agent:get-skills', async () => ['ok'])
    const ws = client(bridge)
    expect((await invoke(ws, 'not-registered')).error.denied).toBe(true)
    expect((await invoke(ws, 'channel:decrypt-key', ['x'])).error.denied).toBe(true)
    expect((await invoke(ws, 'chat:read-attachment', ['/tmp/private.png'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-sdk-messages', ['s-2'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-skills', [{ workspaceId: 'ws-2' }])).error.denied).toBe(true)
  })

  test('大 IPC 响应切成有限大小 UTF-8 分块，序号可完整重组', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:get-sdk-messages', async () => Array.from({ length: 40 }, (_, index) => ({ type: index % 2 === 0 ? 'user' : 'assistant', text: '块界🎐'.repeat(1_000) })))
    const ws = client(bridge)
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'invoke', id: 'chunked', channel: 'agent:get-sdk-messages', args: ['s-1'] })))
    for (let i = 0; i < 100 && !ws.sent.some((frame) => JSON.parse(frame).type === 'chunk'); i++) await new Promise((resolve) => setTimeout(resolve, 2))
    const chunks = ws.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'chunk').sort((a, b) => a.seq - b.seq)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((frame) => frame.total === chunks.length && frame.requestId === 'chunked')).toBe(true)
    const assembled = chunks.map((frame) => frame.data).join('')
    const response = JSON.parse(assembled)
    expect(response.type).toBe('response')
    expect(response.ok).toBe(true)
    expect(response.value.messages).toHaveLength(40)
    expect(chunks.every((frame) => Buffer.byteLength(JSON.stringify(frame)) < 256 * 1024)).toBe(true)
  })

  test('SDK 历史仅对 Web Remote 返回尾部完整轮次窗口并按 session 授权', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:get-sdk-messages', async () => [
      { type: 'user', content: 'one' },
      { type: 'assistant', content: 'answer one' },
      { type: 'user', content: 'two' },
      { type: 'assistant', content: 'answer two' },
    ])
    const ws = client(bridge)
    const response = await invoke(ws, 'agent:get-sdk-messages', ['s-1', { budgetBytes: 1 }])
    expect(response.ok).toBe(true)
    expect(response.value.__webRemoteHistoryWindow).toBe(true)
    expect(response.value.messages.map((message: { type: string }) => message.type)).toEqual(['user', 'assistant'])
    expect(response.value.hasEarlier).toBe(true)
    expect((await invoke(ws, 'agent:get-sdk-messages', ['s-2'])).error.denied).toBe(true)
  })

  test('手机会话 meta 剔除运行时大字段，Pi 回复节点映射改为按需读取', () => {
    const synthetic = Array.from({ length: 925 }, (_, index) => {
      const bindingIndex = index < 350 ? 19 : index < 385 ? 240 : index === 385 ? 2_372 : index < 698 ? 100 : 132
      return {
        id: `${String(index).padStart(4, '0')}-${'i'.repeat(32)}`,
        title: `Synthetic session ${String(index).padStart(4, '0')}`,
        workspaceId: 'workspace-synthetic-00000000000000000001',
        channelId: 'channel-synthetic-000000000000000000001',
        modelId: 'claude-sonnet-4-5',
        createdAt: 1_790_000_000_000 + index,
        updatedAt: 1_790_000_000_000 + index,
        ...(index < 633 ? { sourceAutomationId: `automation-${String(index).padStart(4, '0')}-${'a'.repeat(24)}` } : {}),
        ...(index < 194 ? { parentSessionId: `parent-${'p'.repeat(29)}`, rootSessionId: `root-${'r'.repeat(31)}`, sourceDelegationId: `delegation-${'d'.repeat(25)}`, delegationGoal: 'synthetic goal '.padEnd(1_020, 'g'), delegationStatus: 'completed', delegationRole: 'explore', delegationDepth: 1 } : {}),
        ...(index < 915 ? { stoppedByUser: false } : {}),
        ...(index < 793 ? { archived: false } : {}),
        ...(index < 586 ? { agentCwdMode: 'workspace', reasoningLevel: 'high' } : {}),
        ...(index < 498 ? { sessionWorkbenchLayout: 'split' } : {}),
        ...(index < 287 ? { completedButUnconfirmed: false } : {}),
        ...(index < 197 ? { legacyTranscript: { imported: true } } : {}),
        ...(index < 152 ? { automationGraduated: false } : {}),
        ...(index < 117 ? { openAIThinkingLevel: 'high' } : {}),
        ...(index < 95 ? { isDraft: false } : {}),
        ...(index < 33 ? { starred: false } : {}),
        ...(index < 28 ? { pinned: false } : {}),
        ...(index < 14 ? { explorationParentSessionId: `explore-${'e'.repeat(28)}`, explorationSourceMessageId: `message-${'m'.repeat(28)}`, explorationSourceLabel: 'synthetic label' } : {}),
        ...(index < 15 ? { forkSourceDir: `/synthetic/${'f'.repeat(70)}` } : {}),
        ...(index < 4 ? { attachedDirectories: ['/synthetic/dir'] } : {}),
        ...(index < 194 ? { permissionMode: 'bypassPermissions' } : {}),
        ...(index < 700 ? { piSessionFile: `/synthetic/${'p'.repeat(102)}` } : {}),
        ...(index < 699 ? { piEntryBindings: Object.fromEntries(Array.from({ length: bindingIndex }, (_, key) => [`${String(index).padStart(4, '0')}-${String(key).padStart(4, '0')}-${'k'.repeat(28)}`, 'entry-id'])) } : {}),
      }
    })
    const slim = slimWebRemoteSessionMeta(synthetic) as Array<Record<string, unknown>>
    const before = Buffer.byteLength(JSON.stringify(synthetic))
    const oldStyleSlim = synthetic.map((row): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...row }
      delete copy.delegationGoal
      delete copy.piSessionFile
      const bindings = copy.piEntryBindings
      if (bindings && typeof bindings === 'object') copy.piEntryBindings = Object.fromEntries(Object.keys(bindings).map((key) => [key, true]))
      return copy
    })
    const oldStyleBytes = Buffer.byteLength(JSON.stringify(oldStyleSlim))
    const after = Buffer.byteLength(JSON.stringify(slim))
    expect(synthetic).toHaveLength(925)
    expect(before).toBeGreaterThan(3_000_000)
    expect(oldStyleBytes).toBeGreaterThan(2_400_000)
    expect(after).toBeGreaterThan(200_000)
    expect(after).toBeLessThan(600_000)
    expect(slim[0]).not.toHaveProperty('delegationGoal')
    expect(slim[0]).not.toHaveProperty('piSessionFile')
    expect(slim[0]).not.toHaveProperty('piEntryBindings')
  })

  test('IPC metrics aggregate response bytes/count without retaining payload content', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:list-sessions', async () => [{ id: 's-1', workspaceId: 'ws-1', delegationGoal: 'private text', piSessionFile: '/private/path', piEntryBindings: { 'message-1': 'entry-value' } }])
    const ws = client(bridge)
    const response = await invoke(ws, 'agent:list-sessions')
    expect(response.value[0]).not.toHaveProperty('delegationGoal')
    expect(response.value[0]).not.toHaveProperty('piSessionFile')
    expect(response.value[0]).not.toHaveProperty('piEntryBindings')
    const metric = getWebRemoteMetricsSnapshot().devices[ws.connectionId]?.byChannel['agent:list-sessions']
    expect(metric).toMatchObject({ calls: 1 })
    expect(metric?.responseUtf8Bytes).toBeGreaterThan(0)
    expect(metric?.appSentBytes).toBeGreaterThan(0)
    expect(metric?.estimatedDeflateRawBytes).toBeGreaterThan(0)
    expect(JSON.stringify(getWebRemoteMetricsSnapshot())).not.toContain('private text')
  })

  test('活动与归档会话列表使用与全列表相同的按需元数据瘦身', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const rows = [{ id: 's-1', workspaceId: 'ws-1', piEntryBindings: { 'reply-1': 'entry' }, delegationGoal: 'private', piSessionFile: '/private/session' }]
    bridge.registerInvoke('agent:list-active-sessions', async () => rows)
    bridge.registerInvoke('agent:list-archived-sessions', async () => rows)
    const ws = client(bridge)
    for (const channel of ['agent:list-active-sessions', 'agent:list-archived-sessions']) {
      const result = await invoke(ws, channel)
      expect(result.value[0]).not.toHaveProperty('piEntryBindings')
      expect(result.value[0]).not.toHaveProperty('delegationGoal')
      expect(result.value[0]).not.toHaveProperty('piSessionFile')
    }
  })

  test('Pi reasoning capability 只读元数据不需要 workspace 参数且不暴露秘密', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const capability = { levels: ['off', 'low', 'medium', 'high'], defaultLevel: 'medium' }
    bridge.registerInvoke('agent:get-pi-reasoning-capability', async (_event, channelId, modelId) => {
      expect(channelId).toBe('channel-1')
      expect(modelId).toBe('model-1')
      return capability
    })
    const ws = client(bridge)
    const result = await invoke(ws, 'agent:get-pi-reasoning-capability', ['channel-1', 'model-1'])

    expect(result.error).toBeUndefined()
    expect(result.value).toEqual(capability)
    expect(result.value).not.toHaveProperty('apiKey')
    expect(result.value).not.toHaveProperty('baseUrl')
    expect(getWebRemoteChannelPolicy('agent:get-pi-reasoning-capability')).toMatchObject({ level: 'read', scope: 'none' })
  })

  test('按需 Pi 节点查询受 session 工作区授权保护', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('web-remote:get-session-entry-bindings', async (_event, input) => {
      const sessionId = (input as { sessionId: string }).sessionId
      return { 'reply-1': sessionId === 's-1' }
    })
    const ws = client(bridge)
    expect((await invoke(ws, 'web-remote:get-session-entry-bindings', [{ sessionId: 's-1' }])).value).toEqual({ 'reply-1': true })
    expect((await invoke(ws, 'web-remote:get-session-entry-bindings', [{ sessionId: 's-2' }])).error.denied).toBe(true)
  })

  test('列表返回按工作区过滤，设置/渠道列表不泄露密钥字段', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:list-sessions', async () => [{ id: 's-1', workspaceId: 'ws-1' }, { id: 's-2', workspaceId: 'ws-2' }])
    bridge.registerInvoke('settings:get', async () => ({ theme: 'dark', apiKey: 'secret', nested: { token: 'secret-token', ok: true } }))
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:list-sessions')).value).toEqual([{ id: 's-1', workspaceId: 'ws-1' }])
    const settings = (await invoke(ws, 'settings:get')).value
    expect(settings).toEqual({ theme: 'dark', nested: { ok: true } })
  })

  test('session 事件只发给有权限的设备', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge)
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    mainWindow.webContents.send('agent:title-updated', { sessionId: 's-1', title: 'allowed' })
    mainWindow.webContents.send('agent:title-updated', { sessionId: 's-2', title: 'blocked' })
    const events = ws.sent.map((item) => JSON.parse(item)).filter((item) => item.type === 'event')
    expect(events).toHaveLength(1)
    expect(events[0].value.title).toBe('allowed')
  })

  test('Web Remote stream:complete 去掉5MB messages，桌面仍收到原始事件', async () => {
    const mainWindow = fakeMainWindow.webContents as unknown as { send: (channel: string, ...args: unknown[]) => unknown }
    const originalSend = mainWindow.send
    const desktopCompletePayloads: unknown[] = []
    mainWindow.send = (channel, ...args) => {
      if (channel === 'agent:stream:complete') desktopCompletePayloads.push(args[0])
      return true
    }
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge)
    const channel = 'agent:stream:complete'
    const completion = {
      sessionId: 's-1', runGeneration: 7, startedAt: 10, resultSubtype: 'success',
      messages: Array.from({ length: 5 }, (_, index) => ({ role: 'assistant', text: `${index}:${'x'.repeat(1024 * 1024)}` })),
    }
    const originalEventBytes = Buffer.byteLength(JSON.stringify({ type: 'event', channel, value: completion }))
    try {
      mainWindow.send(channel, completion)
      const frames = ws.sent.map((frame) => JSON.parse(frame))
      const remoteEvent = frames.find((frame) => frame.type === 'event' && frame.channel === channel)
      const mobileEventBytes = Buffer.byteLength(JSON.stringify(remoteEvent))
      expect(originalEventBytes).toBeGreaterThan(5 * 1024 * 1024)
      expect(remoteEvent.value).toMatchObject({ sessionId: 's-1', runGeneration: 7, startedAt: 10, resultSubtype: 'success' })
      expect(remoteEvent.value).not.toHaveProperty('messages')
      expect(mobileEventBytes).toBeLessThan(64 * 1024)
      expect(frames.some((frame) => frame.type === 'chunk')).toBe(false)
      const desktopComplete = desktopCompletePayloads[0] as typeof completion
      expect(desktopComplete.messages).toHaveLength(5)
      expect(desktopComplete.messages[0]!.text).toHaveLength(1024 * 1024 + 2)
      expect(getWebRemoteMetricsSnapshot().devices[ws.connectionId]?.eventBytesByChannel[channel]).toBe(mobileEventBytes)
      expect(getWebRemoteMetricsSnapshot().devices[ws.connectionId]?.streamCompleteCount).toBe(1)
    } finally {
      ws.emit('close', 1000, Buffer.from('test complete'))
      mainWindow.send = originalSend
    }
  })

  test('背压只丢 Agent delta，状态事件和 invoke 响应仍发送', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:list-workspaces', async () => [{ id: 'ws-1', slug: 'one' }])
    const ws = client(bridge)
    ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 1
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_delta', delta: { type: 'text_delta', contentIndex: 0, delta: 'partial' } } })
    mainWindow.webContents.send('agent:stream:complete', { sessionId: 's-1' })
    mainWindow.webContents.send('agent:stream:error', { sessionId: 's-1', error: 'failed' })
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'proma_event', event: { type: 'ask_user_request', request: { requestId: 'ask-1', sessionId: 's-1' } } } })
    mainWindow.webContents.send('agent:session-metadata-changed', { epoch: 'epoch-1', sequence: 1, action: 'upsert', workspaceId: 'ws-1', session: { id: 's-1', title: 'kept', workspaceId: 'ws-1', createdAt: 1, updatedAt: 2 } })
    const response = await invoke(ws, 'agent:list-workspaces')
    const messages = ws.sent.map((frame) => JSON.parse(frame))
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:stream:event' && message.value.payload?.kind === 'sdk_delta')).toBe(false)
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:stream:event' && message.value.payload?.kind === 'proma_event')).toBe(true)
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:stream:complete')).toBe(true)
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:stream:error')).toBe(true)
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:stream:event' && message.value.payload?.kind === 'proma_event')).toBe(true)
    expect(messages.some((message) => message.type === 'event' && message.channel === 'agent:session-metadata-changed')).toBe(true)
    expect(response).toMatchObject({ ok: true, value: [{ id: 'ws-1', slug: 'one' }] })
    ws.emit('close', 1000, Buffer.from('test complete'))
  })

  test('buffer recovery below low-water sends exactly one resync signal', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge)
    ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 1
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_delta', delta: { type: 'text_delta', contentIndex: 0, delta: 'partial' } } })
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_delta', delta: { type: 'text_delta', contentIndex: 0, delta: 'partial-2' } } })
    expect(ws.sent).toHaveLength(0)
    ws.bufferedAmount = EVENT_RESYNC_LOW_WATER_BYTES - 1
    for (let i = 0; i < 20 && !ws.sent.some((frame) => JSON.parse(frame).type === 'resync'); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(ws.sent.map((frame) => JSON.parse(frame).type).filter((type) => type === 'resync')).toHaveLength(1)
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_delta', delta: { type: 'text_delta', contentIndex: 0, delta: 'after' } } })
    expect(ws.sent.map((frame) => JSON.parse(frame).type).filter((type) => type === 'resync')).toHaveLength(1)
    expect(ws.sent.map((frame) => JSON.parse(frame)).some((frame) => frame.type === 'event' && frame.channel === 'agent:stream:event')).toBe(true)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })

  test('每条 IPC 连接建立时记录 v2 open 事件与设备哈希', () => {
    const info = spyOn(console, 'info').mockImplementation(() => {})
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge, { src: 'shim', page: 'page-test-123456' })
    try {
      const openLine = info.mock.calls.map(([line]) => String(line)).find((line) => line.includes('"event":"open"'))
      expect(openLine).toBeDefined()
      const record = JSON.parse(openLine!.slice(openLine!.indexOf('{')))
      expect(record).toMatchObject({ v: 2, connectionId: ws.connectionId, src: 'shim', page: 'page-test-123456', event: 'open' })
      expect(record.d).toMatch(/^[0-9a-f]{10}$/)
      expect(openLine).not.toContain('device-1')
    } finally {
      ws.emit('close', 1000, Buffer.from('test complete'))
      info.mockRestore()
    }
  })

  test('同一设备的并发连接保留独立积压指标与事件通道字节', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const first = client(bridge)
    const second = client(bridge)
    expect(first.connectionId).not.toBe(second.connectionId)
    first.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 10
    second.bufferedAmount = 64
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_delta', delta: { type: 'text_delta', contentIndex: 0, delta: 'per-connection' } } })
    const metrics = getWebRemoteMetricsSnapshot().devices
    const firstMetrics = metrics[first.connectionId]
    const secondMetrics = metrics[second.connectionId]
    expect(firstMetrics).toMatchObject({ connectionId: first.connectionId, deviceId: 'device-1', bufferedAmountPeak: EVENT_BACKPRESSURE_BYTES + 10, backpressureDroppedEvents: 1, resyncCount: 0 })
    expect(secondMetrics).toMatchObject({ connectionId: second.connectionId, deviceId: 'device-1', backpressureDroppedEvents: 0 })
    expect(secondMetrics?.eventBytesByChannel['agent:stream:event']).toBeGreaterThan(0)
    expect(firstMetrics?.eventBytesByChannel['agent:stream:event'] ?? 0).toBe(0)
    first.emit('close', 1000, Buffer.from('test complete'))
    second.emit('close', 1000, Buffer.from('test complete'))
    expect(getWebRemoteMetricsSnapshot().devices[first.connectionId]).toBeUndefined()
    expect(getWebRemoteMetricsSnapshot().devices[second.connectionId]).toBeUndefined()
  })

  test('会话元数据事件按工作区过滤、脱敏并将越权迁移降为移除通知', async () => {
    expect(getWebRemoteChannelPolicy('agent:session-metadata-changed')).toMatchObject({ level: 'read', scope: 'workspace' })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const ws = client(bridge)
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    const channel = 'agent:session-metadata-changed'
    mainWindow.webContents.send(channel, { epoch: 'boot-1', sequence: 1, action: 'upsert', workspaceId: 'ws-1', clearedFields: ['parentSessionId', 'piSessionFile', 'delegationGoal'], session: { id: 's-1', title: 'renamed', workspaceId: 'ws-1', createdAt: 1, updatedAt: 2, parentSessionId: 'parent-1', rootSessionId: 'root-1', sourceDelegationId: 'delegation-1', delegationStatus: 'running', sourceAutomationId: 'automation-1', piEntryBindings: { private: 'binding' }, delegationGoal: 'secret goal', piSessionFile: '/private/session', apiKey: 'secret' } })
    mainWindow.webContents.send(channel, { epoch: 'boot-1', sequence: 2, action: 'upsert', workspaceId: 'ws-2', session: { id: 's-2', title: 'unauthorized', workspaceId: 'ws-2', createdAt: 1, updatedAt: 2 } })
    mainWindow.webContents.send(channel, { epoch: 'boot-1', sequence: 3, action: 'upsert', workspaceId: 'ws-2', previousWorkspaceId: 'ws-1', session: { id: 's-1', title: 'renamed', workspaceId: 'ws-2', createdAt: 1, updatedAt: 3, piSessionFile: '/private/session' } })
    mainWindow.webContents.send(channel, { epoch: 'boot-1', sequence: 4, action: 'remove', workspaceId: 'ws-1', session: { id: 's-1', title: 'deleted title', workspaceId: 'ws-1', createdAt: 1, updatedAt: 4, piSessionFile: '/private/session' } })
    const events = ws.sent.map((item) => JSON.parse(item)).filter((item) => item.type === 'event' && item.channel === channel)
    expect(events).toHaveLength(3)
    expect(events[0].value).toMatchObject({ epoch: 'boot-1', sequence: 1, action: 'upsert' })
    expect(events[0].value.session).toMatchObject({
      id: 's-1', title: 'renamed', workspaceId: 'ws-1', parentSessionId: 'parent-1', rootSessionId: 'root-1',
      sourceDelegationId: 'delegation-1', delegationStatus: 'running', sourceAutomationId: 'automation-1',
    })
    expect(events[0].value.clearedFields).toEqual(['parentSessionId'])
    for (const key of ['piEntryBindings', 'delegationGoal', 'piSessionFile', 'apiKey']) expect(events[0].value.session).not.toHaveProperty(key)
    expect(events[1].value).toEqual({ epoch: 'boot-1', sequence: 3, action: 'remove', workspaceId: 'ws-1', session: { id: 's-1' } })
    expect(events[2].value).toEqual({ epoch: 'boot-1', sequence: 4, action: 'remove', workspaceId: 'ws-1', session: { id: 's-1' } })
    expect(events.map((event) => event.value.sequence)).toEqual([1, 3, 4])
  })

  test('会话流事件只镜像给授权工作区，含 SDK 内容与交互事件', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:list-workspaces', async () => [])
    const ws = client(bridge)
    await invoke(ws, 'agent:list-workspaces') // ensure main window send is mirrored
    const mainWindow = (await import('../../main-window-store')).getMainWindow()!
    const sendInteraction = (sessionId: string, type: string, requestId: string) => mainWindow.webContents.send('agent:stream:event', {
      sessionId,
      payload: { kind: 'proma_event', event: { type, request: { requestId, sessionId, questions: [], allowedPrompts: [], planDocument: { filePath: '/session/plan/plan.md', displayName: 'plan.md', contentHash: 'hash' } } } },
    })
    sendInteraction('s-1', 'ask_user_request', 'ask-1')
    sendInteraction('s-1', 'exit_plan_mode_request', 'plan-1')
    sendInteraction('s-2', 'exit_plan_mode_request', 'plan-2')
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-1', payload: { kind: 'sdk_message', message: { type: 'assistant', message: { content: 'visible response' } } } })
    mainWindow.webContents.send('agent:stream:event', { sessionId: 's-2', payload: { kind: 'sdk_message', message: { type: 'assistant', message: { content: 'other workspace' } } } })
    const events = ws.sent.map((item) => JSON.parse(item)).filter((item) => item.type === 'event' && item.channel === 'agent:stream:event')
    expect(events).toHaveLength(3)
    expect(events.every((item) => item.value.sessionId === 's-1')).toBe(true)
    expect(events.map((item) => item.value.payload.kind === 'proma_event' ? item.value.payload.event.type : item.value.payload.kind)).toEqual(['ask_user_request', 'exit_plan_mode_request', 'sdk_message'])
    expect(events[1].value.payload.event.request.planDocument.filePath).toBe('/session/plan/plan.md')
  })

  test('手机附件拒绝路径穿越、25MB 超限和未授权会话，合法附件正常写入', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    let saved: unknown
    bridge.registerInvoke('agent:save-files-to-session', async (_event, input) => { saved = input; return [{ filename: 'note.txt', targetPath: '/sessions/s-1/attachments/note.txt' }] })
    const ws = client(bridge)
    const base = { workspaceSlug: 'one', sessionId: 's-1', files: [{ filename: 'note.txt', data: Buffer.from('hello').toString('base64') }] }
    const traversal = await invoke(ws, 'agent:save-files-to-session', [{ ...base, files: [{ filename: '../escape.txt', data: 'aGVsbG8=' }] }])
    expect(traversal.error.denied).toBe(true)
    expect(traversal.error.reason).toContain('文件名不安全')

    const oversizedData = Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64')
    const oversized = await invoke(ws, 'agent:save-files-to-session', [{ ...base, files: [{ filename: 'large.bin', data: oversizedData }] }])
    expect(oversized.error.denied).toBe(true)
    expect(oversized.error.reason).toContain('25MB')

    const unauthorized = await invoke(ws, 'agent:save-files-to-session', [{ ...base, sessionId: 's-2' }])
    expect(unauthorized.error.denied).toBe(true)
    expect(unauthorized.error.reason).toContain('授权范围')

    const normal = await invoke(ws, 'agent:save-files-to-session', [base])
    expect(normal.ok).toBe(true)
    expect(normal.value[0].targetPath).toContain('/sessions/s-1/')
    expect(saved).toEqual(base)
  })

  test('personal session usage is read-only and scoped to the authorized session', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('agent:get-personal-session-usage', async (_event, sessionId) => ({ sessionId, requests: 1 }))
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:get-personal-session-usage', ['session-1-valid'])).value.children).toBeNull()
    expect((await invoke(ws, 'agent:get-personal-session-usage', ['session-2-valid'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-personal-session-usage', ['s-1'])).ok).toBe(false)
  })

  test('confirm 通道首次返回挑战，带一次性 token 才执行', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    let calls = 0
    bridge.registerInvoke('planning:delete-todo', async () => { calls++; return { deleted: true } })
    const ws = client(bridge)
    const first = await invoke(ws, 'planning:delete-todo', [{ id: 'todo-1' }])
    expect(first.error.needsConfirm).toBe(true)
    expect(calls).toBe(0)
    const second = await invoke(ws, 'planning:delete-todo', [{ id: 'todo-1' }], { confirmToken: first.error.token })
    expect(second.ok).toBe(true)
    expect(calls).toBe(1)
    const third = await invoke(ws, 'planning:delete-todo', [{ id: 'todo-1' }], { confirmToken: first.error.token })
    expect(third.error.needsConfirm).toBe(true)
    expect(calls).toBe(1)
  })
  test('显式表覆盖登记表/导出常量，runtime file 通道也已登记', () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    const runtimeChannels = ['agent:list-directory', 'file:exists-batch', 'file:office-to-html', 'file:prepare-pdf-preview', 'file:read-binary-base64', 'file:resolve-and-read', 'file:resolve-html-preview-path', 'file:resolve-markdown-media', 'file:resolve-path', 'file:write-text', 'migration:open-data-folder']
    for (const channel of runtimeChannels) bridge.registerInvoke(channel, async () => null)
    expect(bridge.getUnclassifiedRegisteredChannels()).toEqual([])
    expect(Object.keys(WEB_REMOTE_CHANNEL_POLICY).every((channel) => getDeclaredWebRemoteChannels().includes(channel))).toBe(true)
    bridge.registerInvoke('future:unreviewed', async () => null)
    expect(bridge.getUnclassifiedRegisteredChannels()).toEqual(['future:unreviewed'])
  })

  test('file 通道必须位于 realpath 后的允许根，MCP env/headers 只保留键名', async () => {
    const root = mkdtempSync(join(tmpdir(), 'web-remote-file-root-'))
    const file = join(root, 'note.md')
    writeFileSync(file, '# ok')
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, { ...resolvers, getPathRoots: () => [{ path: root }] })
    bridge.registerInvoke('file:resolve-and-read', async () => ({ ok: true }))
    bridge.registerInvoke('agent:get-mcp-config', async () => ({ env: { TOKEN: 'super-secret' }, headers: { Authorization: 'Bearer super-secret' }, name: 'demo' }))
    const ws = client(bridge)
    expect((await invoke(ws, 'file:resolve-and-read', [file])).ok).toBe(true)
    expect((await invoke(ws, 'file:resolve-and-read', ['/tmp/outside-secret.md'])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:get-mcp-config', [{ workspaceId: 'ws-1' }])).value).toEqual({ env: { TOKEN: '[REDACTED]' }, headers: { Authorization: '[REDACTED]' }, name: 'demo' })
    expect((await invoke(ws, 'agent:get-mcp-config', ['one'])).ok).toBe(true)
  })

  test('agent:list-directory 仅允许已授权 workspace/session 内的绝对路径', async () => {
    const root = mkdtempSync(join(tmpdir(), 'web-remote-directory-root-'))
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, { ...resolvers, getPathRoots: () => [{ path: root }] })
    let calls = 0
    bridge.registerInvoke('agent:list-directory', async () => { calls++; return [{ name: 'fixture.txt' }] })
    const ws = client(bridge)
    const access = { sessionId: 's-1', unrestricted: true }
    expect((await invoke(ws, 'agent:list-directory', [root, access])).value).toEqual([{ name: 'fixture.txt' }])
    expect((await invoke(ws, 'agent:list-directory', ['/tmp/outside', access])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:list-directory', ['relative', access])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:list-directory', [root, { sessionId: 's-2', unrestricted: true }])).error.denied).toBe(true)
    expect(calls).toBe(1)
  })

  test('planning write 级无需确认，删除仍需确认，denied workspace-window 通道始终拒绝', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, resolvers)
    bridge.registerInvoke('planning:create-todo', async () => ({ id: 'todo' }))
    bridge.registerInvoke('planning:delete-todo', async () => ({ deleted: true }))
    const ws = client(bridge)
    expect((await invoke(ws, 'planning:create-todo', [{ title: 'harness-confirm-test' }])).ok).toBe(true)
    expect((await invoke(ws, 'planning:delete-todo', [{ id: 'todo' }])).error.needsConfirm).toBe(true)
    expect((await invoke(ws, 'agent:open-workspace-memory-window', [{ workspaceId: 'ws-1' }])).error.denied).toBe(true)
  })

})

describe('personal terminal bridge authorization', () => {
  const terminalScopes = (externalAccess = 'read-write') => ({
    getSessionMeta: (id: string) => id === 'session-a' ? { workspaceId: 'ws-a' } : id === 'session-b' ? { workspaceId: 'ws-b' } : undefined,
    getTerminalSessionId: (id: string) => id === 'terminal-a' ? 'session-a' : id === 'terminal-b' ? 'session-b' : undefined,
    listWorkspaces: () => [{ id: 'ws-a', slug: 'a', externalAccess }, { id: 'ws-b', slug: 'b', externalAccess: 'read-write' }],
  })
  test('only existing-terminal input/snapshot/list and session-filtered events are classified', () => {
    for (const channel of ['terminal:input', 'terminal:snapshot', 'terminal:output', 'terminal:exit', 'terminal:agent-open', 'terminal:agent-close', 'web-remote:list-session-terminals', 'web-remote:terminal-resync']) {
      expect(getWebRemoteChannelPolicy(channel)).toMatchObject({ level: 'session', scope: 'session' })
    }
    for (const channel of ['terminal:create', 'terminal:kill', 'terminal:resize', 'terminal:ack-output', 'agent:open-terminal', 'agent:open-folder-in-terminal']) {
      expect(getWebRemoteChannelPolicy(channel)?.level).toBe('denied')
    }
  })
  test('denies unknown terminal, unauthorized owner, spoofed session, and both restricted modes', async () => {
    for (const externalAccess of ['read-write', 'confined', 'read-only']) {
      const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, terminalScopes(externalAccess))
      const ws = client(bridge)
      for (const terminalId of ['unknown', 'terminal-b', ...(externalAccess !== 'read-write' ? ['terminal-a'] : [])]) {
        expect((await invoke(ws, 'terminal:snapshot', [terminalId, { sessionId: 'session-a' }])).error.denied).toBe(true)
        expect((await invoke(ws, 'terminal:input', [{ terminalId, sessionId: 'session-a', data: 'sentinel', mode: 'password' }])).error.denied).toBe(true)
      }
      if (externalAccess !== 'read-write') expect((await invoke(ws, 'web-remote:list-session-terminals', [{ sessionId: 'session-a' }])).error.denied).toBe(true)
      for (const channel of ['terminal:create', 'terminal:kill', 'terminal:resize', 'terminal:ack-output', 'agent:open-terminal', 'agent:open-folder-in-terminal']) expect((await invoke(ws, channel, [{ sessionId: 'session-a' }])).error.denied).toBe(true)
      ws.emit('close', 1000, Buffer.from(''))
    }
  })
  test('all terminal events enforce main ownership and restricted access; only output pauses at high water', () => {
    for (const access of ['read-write', 'confined', 'read-only']) {
      const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, terminalScopes(access))
      const ws = client(bridge)
      ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES * 10
      for (const channel of ['terminal:output', 'terminal:exit', 'terminal:agent-open', 'terminal:agent-close']) {
        expect(isReconstructibleStreamDelta(channel, { data: 'x' })).toBe(false)
        const before = ws.sent.length
        ;(bridge as any).broadcast(channel, { terminalId: 'terminal-a', sessionId: 'session-a', sequence: 1, data: 'x' })
        expect(ws.sent.length - before).toBe(access === 'read-write' && channel !== 'terminal:output' ? 1 : 0)
        const after = ws.sent.length
        ;(bridge as any).broadcast(channel, { terminalId: 'terminal-b', sessionId: 'session-a', data: 'secret' })
        ;(bridge as any).broadcast(channel, { terminalId: 'unknown', sessionId: 'session-a', data: 'secret' })
        expect(ws.sent.length).toBe(after)
      }
      ws.emit('close', 1000, Buffer.from(''))
    }
  })
  test('slow terminal clients stop queuing output, then receive one scoped ID-only resync; fast clients continue', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, terminalScopes())
    const slow = client(bridge), fast = client(bridge)
    const send = slow.send.bind(slow)
    slow.send = (payload) => { slow.bufferedAmount += Buffer.byteLength(payload); send(payload) }
    try {
      for (let sequence = 1; sequence <= 1000; sequence++) {
        ;(bridge as any).broadcast('terminal:output', { terminalId: 'terminal-a', sequence, data: 'x'.repeat(8192) })
      }
      expect(slow.bufferedAmount).toBeLessThan(EVENT_BACKPRESSURE_BYTES + 9000)
      expect(fast.sent).toHaveLength(1000)
      expect(slow.sent.length).toBeLessThan(1000)
      slow.bufferedAmount = EVENT_RESYNC_LOW_WATER_BYTES + 1
      const pausedCount = slow.sent.length
      ;(bridge as any).broadcast('terminal:output', { terminalId: 'terminal-a', sequence: 1001, data: 'still-paused' })
      expect(slow.sent).toHaveLength(pausedCount)
      slow.bufferedAmount = EVENT_RESYNC_LOW_WATER_BYTES - 1
      for (let i = 0; i < 30 && !slow.sent.some(frame => JSON.parse(frame).channel === 'web-remote:terminal-resync'); i++) await new Promise(resolve => setTimeout(resolve, 10))
      const notices = slow.sent.map(frame => JSON.parse(frame)).filter(frame => frame.channel === 'web-remote:terminal-resync')
      expect(notices).toEqual([{ type: 'event', channel: 'web-remote:terminal-resync', value: { terminalIds: ['terminal-a'] } }])
      expect(fast.sent.some(frame => JSON.parse(frame).channel === 'web-remote:terminal-resync')).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(slow.sent.filter(frame => JSON.parse(frame).channel === 'web-remote:terminal-resync')).toHaveLength(1)
      ;(bridge as any).broadcast('terminal:output', { terminalId: 'terminal-a', sequence: 1002, data: 'tail' })
      expect(JSON.parse(slow.sent.at(-1)!)).toMatchObject({ channel: 'terminal:output', value: { sequence: 1002 } })
    } finally { slow.emit('close', 1000, Buffer.from('')); fast.emit('close', 1000, Buffer.from('')) }
  })
  test('dirty terminal IDs are individually filtered and recover after a temporary restriction is removed', async () => {
    let accessB = 'read-write'
    const scopes = { ...terminalScopes(), listWorkspaces: () => [{ id: 'ws-a', slug: 'a', externalAccess: 'read-write' }, { id: 'ws-b', slug: 'b', externalAccess: accessB }] }
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a', 'ws-b'] }, scopes)
    const ws = client(bridge)
    try {
      ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 1
      for (const terminalId of ['terminal-a', 'terminal-b', 'unknown']) (bridge as any).broadcast('terminal:output', { terminalId, sequence: 1, data: 'skipped' })
      accessB = 'confined'
      ws.bufferedAmount = 0
      for (let i = 0; i < 30 && ws.sent.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(ws.sent.map(frame => JSON.parse(frame).value)).toEqual([{ terminalIds: ['terminal-a'] }])
      accessB = 'read-write'
      for (let i = 0; i < 30 && ws.sent.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(ws.sent.map(frame => JSON.parse(frame).value)).toEqual([{ terminalIds: ['terminal-a'] }, { terminalIds: ['terminal-b'] }])
      expect(ws.readyState).toBe(1)
    } finally { ws.emit('close', 1000, Buffer.from('')) }
  })
  test('pending terminal resync rechecks ownership, scope and access, including close cleanup', async () => {
    for (const restriction of ['confined', 'read-only', 'missing', 'owner-change', 'scope-change', 'close', 'error']) {
      let access = 'read-write', owner = 'session-a', workspace = 'ws-a'
      const scopes = { ...terminalScopes(), getTerminalSessionId: (id: string) => id === 'terminal-a' ? owner : undefined,
        getSessionMeta: () => ({ workspaceId: workspace }),
        listWorkspaces: () => access === 'missing' ? [] : [{ id: 'ws-a', slug: 'a', externalAccess: access }] }
      const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, scopes)
      const ws = client(bridge)
      ws.bufferedAmount = EVENT_BACKPRESSURE_BYTES + 1
      ;(bridge as any).broadcast('terminal:output', { terminalId: 'terminal-a', sequence: 1, data: 'private-output' })
      expect(ws.sent).toHaveLength(0)
      if (restriction === 'owner-change') owner = ''
      else if (restriction === 'scope-change') workspace = 'ws-b'
      else if (restriction === 'close' || restriction === 'error') ws.emit(restriction, 1000, Buffer.from(''))
      else access = restriction
      ws.bufferedAmount = 0
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(ws.sent).toHaveLength(0)
      expect((bridge as any).eventAllowed('web-remote:terminal-resync', { terminalIds: ['terminal-a', 'terminal-b'] })).toBe(false)
      ws.emit('close', 1000, Buffer.from(''))
    }
  })
  test('a workspace restriction change during an in-flight remote call is rechecked', async () => {
    const terminal = await import('../../personal-remote-terminal')
    let access = 'read-write'
    const scopes = terminalScopes()
    scopes.listWorkspaces = () => [{ id: 'ws-a', slug: 'a', externalAccess: access }, { id: 'ws-b', slug: 'b', externalAccess: 'read-write' }]
    const execute = spyOn(terminal, 'executeRemoteTerminal').mockImplementation(async (_channel, _args, _owner, allowed) => {
      access = 'confined'
      expect(allowed()).toBe(false)
      return 'must-not-return'
    })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, scopes)
    const ws = client(bridge)
    try {
      expect((await invoke(ws, 'terminal:snapshot', ['terminal-a'])).ok).toBe(false)
      expect(JSON.stringify(ws.sent)).not.toContain('must-not-return')
    } finally { execute.mockRestore(); ws.emit('close', 1000, Buffer.from('')) }
  })
  test('input bypasses desktop fakeEvent/metrics and errors never echo password or service details', async () => {
    const terminal = await import('../../personal-remote-terminal')
    const execute = spyOn(terminal, 'executeRemoteTerminal').mockImplementation(async (_channel, args, _owner, allowed) => {
      expect(allowed()).toBe(true)
      if ((args[0] as { data: string }).data.includes('FAIL')) throw new Error((args[0] as { data: string }).data)
      return null
    })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-a'] }, terminalScopes())
    const ws = client(bridge)
    let desktopCalled = false
    bridge.registerInvoke('terminal:input', () => { desktopCalled = true; throw new Error('desktop handler must not run') })
    try {
      expect((await invoke(ws, 'terminal:input', [{ terminalId: 'terminal-a', data: 'PASSWORD_SENTINEL', mode: 'password' }])).ok).toBe(true)
      const failed = await invoke(ws, 'terminal:input', [{ terminalId: 'terminal-a', data: 'PASSWORD_SENTINEL_FAIL', mode: 'password' }])
      expect(failed.ok).toBe(false)
      expect(JSON.stringify(ws.sent)).not.toContain('PASSWORD_SENTINEL')
      expect(JSON.stringify(bridge.getMetricsSnapshot())).not.toContain('PASSWORD_SENTINEL')
      expect(bridge.getMetricsSnapshot().devices[ws.connectionId]?.byChannel['terminal:input']).toBeUndefined()
      expect(desktopCalled).toBe(false)
    } finally { execute.mockRestore(); ws.emit('close', 1000, Buffer.from('')) }
  })
})

describe('personal workspace routing remote boundaries', () => {
  const workspaces = [{ id: 'ws-1', slug: 'one' }, { id: 'ws-2', slug: 'two' }, { id: 'ws-3', slug: 'three' }]
  const routingResolvers = {
    getSessionMeta: (id: string) => id === 's-1' ? { workspaceId: 'ws-1' } : id === 's-2' ? { workspaceId: 'ws-2' } : undefined,
    listWorkspaces: () => workspaces,
    getSessionMoveWorkspaceIds: () => ['ws-1'],
  }
  const suggestion = { sessionId: 's-1', workspace: 'two', reason: 'Topic', status: 'pending', targetWorkspaceId: 'ws-2', targetWorkspaceName: 'Two' }
  test('all three routing channels declared and classified; move stays confirm', () => {
    for (const channel of ['agent:personal-workspace-move-get', 'agent:personal-workspace-move-dismiss', 'agent:personal-workspace-move-changed']) expect(getDeclaredWebRemoteChannels()).toContain(channel)
    expect(getWebRemoteChannelPolicy('agent:personal-workspace-move-get')).toMatchObject({ level: 'read', scope: 'session' })
    expect(getWebRemoteChannelPolicy('agent:personal-workspace-move-changed')).toMatchObject({ level: 'read', scope: 'session' })
    expect(getWebRemoteChannelPolicy('agent:personal-workspace-move-dismiss')).toMatchObject({ level: 'session', scope: 'session' })
    expect(getWebRemoteChannelPolicy('agent:move-session-to-workspace')?.level).toBe('confirm')
  })
  test('get/event hide unauthorized target; dismiss scopes to session; allowed mobile sees banner', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, routingResolvers)
    bridge.registerInvoke('agent:personal-workspace-move-get', async () => suggestion)
    bridge.registerInvoke('agent:personal-workspace-move-dismiss', async () => ({ saved: true }))
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 's-1' }])).value).toBeNull()
    expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 's-2' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:personal-workspace-move-dismiss', [{ sessionId: 's-2' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:personal-workspace-move-dismiss', [{ sessionId: 's-1' }])).value).toEqual({ saved: true })
    const before = ws.sent.length
    ;(bridge as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 's-1', suggestion })
    ;(bridge as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 's-2', suggestion: null })
    expect(ws.sent).toHaveLength(before)
    ;(bridge as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 's-1', suggestion: null })
    expect(JSON.parse(ws.sent.at(-1)!).value).toEqual({ sessionId: 's-1', suggestion: null })
    ws.emit('close', 1000, Buffer.from('test complete'))
    const allowed = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1', 'ws-2'] }, routingResolvers)
    allowed.registerInvoke('agent:personal-workspace-move-get', async () => suggestion)
    const phone = client(allowed)
    expect((await invoke(phone, 'agent:personal-workspace-move-get', [{ sessionId: 's-1' }])).value).toEqual(suggestion)
    const offset = phone.sent.length
    ;(allowed as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 's-1', suggestion })
    expect(phone.sent.slice(offset).map(v => JSON.parse(v)).filter(v => v.type === 'event')[0].value.suggestion).toEqual(suggestion)
    phone.emit('close', 1000, Buffer.from('test complete'))
  })
  test('existing move requires authorized source, target and all descendants before one-time confirmation', async () => {
    let children = ['ws-1']
    let calls = 0
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1', 'ws-2'] }, { ...routingResolvers, getSessionMoveWorkspaceIds: () => children })
    bridge.registerInvoke('agent:move-session-to-workspace', async () => { calls++; return { moved: true } })
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:move-session-to-workspace', [{ sessionId: 's-1', targetWorkspaceId: 'ws-3' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'agent:move-session-to-workspace', [{ sessionId: 'missing', targetWorkspaceId: 'ws-1', workspaceId: 'ws-1' }])).error.denied).toBe(true)
    children = ['ws-1', 'ws-3']
    expect((await invoke(ws, 'agent:move-session-to-workspace', [{ sessionId: 's-1', targetWorkspaceId: 'ws-2' }])).error.denied).toBe(true)
    expect(calls).toBe(0)
    children = ['ws-1']
    const args = [{ sessionId: 's-1', targetWorkspaceId: 'ws-2' }]
    const challenge = await invoke(ws, 'agent:move-session-to-workspace', args)
    expect(challenge.error.needsConfirm).toBe(true)
    expect((await invoke(ws, 'agent:move-session-to-workspace', args, { confirmToken: challenge.error.token })).value).toEqual({ moved: true })
    expect(calls).toBe(1)
    expect((await invoke(ws, 'agent:move-session-to-workspace', args, { confirmToken: challenge.error.token })).error.needsConfirm).toBe(true)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })
})

test('routing get rechecks source authorization after an asynchronous handler', async () => {
  let workspaceId = 'ws-1'
  const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1', 'ws-2'] }, {
    getSessionMeta: () => ({ workspaceId }),
    listWorkspaces: () => [{ id: 'ws-1', slug: 'one' }, { id: 'ws-2', slug: 'two' }, { id: 'ws-3', slug: 'three' }],
  })
  bridge.registerInvoke('agent:personal-workspace-move-get', async () => {
    workspaceId = 'ws-3'
    return { sessionId: 's-1', targetWorkspaceId: 'ws-2', reason: 'Do not disclose after move' }
  })
  const ws = client(bridge)
  expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 's-1' }])).value).toBeNull()
  ws.emit('close', 1000, Buffer.from('test complete'))
})

describe('new workspace suggestion on mobile', () => {
  const resolvers = { getSessionMeta: (id: string) => ({ workspaceId: id === 'allowed-session' ? 'source' : 'private' }), listWorkspaces: () => [{ id: 'source', slug: 'source' }, { id: 'private', slug: 'private' }, { id: 'created', slug: 'created' }] }
  const proposal = { sessionId: 'allowed-session', newWorkspace: { name: 'New Brand', description: 'Long-term project' }, reason: 'ongoing', status: 'pending', targetWorkspaceName: 'New Brand' }
  test('authorized mobile sees an uncreated proposal; created unauthorized target and other source stay hidden', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['source'] }, resolvers)
    let value: unknown = proposal
    bridge.registerInvoke('agent:personal-workspace-move-get', async () => value)
    const ws = client(bridge)
    expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 'allowed-session' }])).value).toEqual(proposal)
    expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 'private-session' }])).error.denied).toBe(true)
    ;(bridge as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 'allowed-session', suggestion: proposal })
    expect(JSON.parse(ws.sent.at(-1)!).value.suggestion).toEqual(proposal)
    const before = ws.sent.length
    value = { ...proposal, targetWorkspaceId: 'created', createdWorkspace: { id: 'created', slug: 'created', name: 'New Brand' } }
    ;(bridge as any).broadcast('agent:personal-workspace-move-changed', { sessionId: 'allowed-session', suggestion: value })
    expect(ws.sent).toHaveLength(before)
    expect((await invoke(ws, 'agent:personal-workspace-move-get', [{ sessionId: 'allowed-session' }])).value).toBeNull()
    ws.emit('close', 1000, Buffer.from('test complete'))
  })
  test('creation stays confirm-classified but this workflow explicitly requires desktop; generic create policy unchanged', async () => {
    expect(getDeclaredWebRemoteChannels()).toContain('agent:personal-workspace-move-create')
    expect(getWebRemoteChannelPolicy('agent:personal-workspace-move-create')).toMatchObject({ level: 'confirm', scope: 'session' })
    expect(getWebRemoteChannelPolicy('agent:create-workspace')).toMatchObject({ level: 'confirm', scope: 'none' })
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['source'] }, resolvers)
    let calls = 0
    bridge.registerInvoke('agent:personal-workspace-move-create', async () => { calls++; return { id: 'created' } })
    const ws = client(bridge)
    const result = await invoke(ws, 'agent:personal-workspace-move-create', [{ sessionId: 'allowed-session' }])
    expect(result.error.denied).toBe(true)
    expect(result.error.reason).toContain('请在桌面端操作')
    expect(calls).toBe(0)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })

  test('GLOBAL_AGENTS.md channels enforce workspace scope on read and one-time confirmation on write', async () => {
    expect(getDeclaredWebRemoteChannels()).toContain('agent:personal-read-global-agents-md')
    expect(getDeclaredWebRemoteChannels()).toContain('agent:personal-write-global-agents-md')
    expect(getWebRemoteChannelPolicy('agent:personal-read-global-agents-md')).toMatchObject({ level: 'workspace', scope: 'workspace' })
    expect(getWebRemoteChannelPolicy('agent:personal-write-global-agents-md')).toMatchObject({ level: 'confirm', scope: 'workspace' })

    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['source'] }, resolvers)
    let readCalls = 0
    let writeCalls = 0
    bridge.registerInvoke('agent:personal-read-global-agents-md', async () => { readCalls++; return { relativePath: 'GLOBAL_AGENTS.md', isText: true, size: 6, content: 'global' } })
    bridge.registerInvoke('agent:personal-write-global-agents-md', async () => { writeCalls++; return undefined })

    const ws = client(bridge)
    const deniedRead = await invoke(ws, 'agent:personal-read-global-agents-md', ['target'])
    expect(deniedRead.error.denied).toBe(true)
    expect(readCalls).toBe(0)

    const allowedRead = await invoke(ws, 'agent:personal-read-global-agents-md', ['source'])
    expect(allowedRead.error).toBeUndefined()
    expect(allowedRead.value.content).toBe('global')
    expect(readCalls).toBe(1)

    const deniedWrite = await invoke(ws, 'agent:personal-write-global-agents-md', ['target', 'next', 'global'])
    expect(deniedWrite.error.denied).toBe(true)
    expect(writeCalls).toBe(0)

    const challenge = await invoke(ws, 'agent:personal-write-global-agents-md', ['source', 'next', 'global'])
    expect(challenge.error.needsConfirm).toBe(true)
    expect(challenge.error.summary).toContain('GLOBAL_AGENTS.md')
    expect(writeCalls).toBe(0)

    const confirmedWrite = await invoke(ws, 'agent:personal-write-global-agents-md', ['source', 'next', 'global'], { confirmToken: challenge.error.token })
    expect(confirmedWrite.error).toBeUndefined()
    expect(writeCalls).toBe(1)

    const replayedWrite = await invoke(ws, 'agent:personal-write-global-agents-md', ['source', 'next', 'global'], { confirmToken: challenge.error.token })
    expect(replayedWrite.error.needsConfirm).toBe(true)
    expect(writeCalls).toBe(1)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })
})

describe('personal control plane remote boundaries', () => {
  const controlResolvers = {
    getSessionMeta: (id: string) => id === 's-1' ? { workspaceId: 'ws-1' } : id === 's-2' ? { workspaceId: 'ws-2' } : undefined,
    listWorkspaces: () => [{ id: 'ws-1', slug: 'alpha' }, { id: 'ws-2', slug: 'beta' }],
  }

  test('control plane policy unlocks 4 channels with minimal scope and keeps rebuild-search-index denied', () => {
    expect(getWebRemoteChannelPolicy('personal-control-plane:rebuild-search-index')).toMatchObject({ level: 'denied', scope: 'none' })
    expect(getWebRemoteChannelPolicy('personal-control-plane:get-t3-watch-snapshot')).toMatchObject({ level: 'read', scope: 'none' })
    expect(getWebRemoteChannelPolicy('personal-control-plane:get-project-graph')).toMatchObject({ level: 'read', scope: 'none' })
    expect(getWebRemoteChannelPolicy('personal-control-plane:get-state')).toMatchObject({ level: 'read', scope: 'none' })
    expect(getWebRemoteChannelPolicy('personal-control-plane:update-state')).toMatchObject({ level: 'write', scope: 'none' })
  })

  test('rebuild-search-index remains denied on Web Remote', async () => {
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers)
    let calls = 0
    bridge.registerInvoke('personal-control-plane:rebuild-search-index', async () => { calls++; return { ok: true } })
    const ws = client(bridge)
    const result = await invoke(ws, 'personal-control-plane:rebuild-search-index')
    expect(result.ok).toBe(false)
    expect(result.error.denied).toBe(true)
    expect(calls).toBe(0)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })

  test('get-t3-watch-snapshot filters unauthorized sessions and always strips worktreePath', async () => {
    const watches = [
      { threadId: 't-1', parentSessionId: 's-1', title: 'allowed', branch: 'feat/a', worktreePath: '/Users/me/wt-1', registeredAt: 1 },
      { threadId: 't-2', parentSessionId: 's-2', title: 'blocked', worktreePath: '/Users/me/wt-2', registeredAt: 2 },
      { threadId: 't-3', parentSessionId: 'missing', title: 'orphan', worktreePath: '/Users/me/wt-3', registeredAt: 3 },
    ]
    const restricted = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      readT3WatchSnapshot: () => ({ watches, updatedAt: 100 }),
    })
    const ws = client(restricted)
    const res = await invoke(ws, 'personal-control-plane:get-t3-watch-snapshot')
    expect(res.ok).toBe(true)
    expect(res.value.updatedAt).toBe(100)
    expect(res.value.watches).toEqual([{ threadId: 't-1', parentSessionId: 's-1', title: 'allowed', branch: 'feat/a', registeredAt: 1 }])
    expect(res.value.watches[0]).not.toHaveProperty('worktreePath')
    ws.emit('close', 1000, Buffer.from('test complete'))

    const allScope = new WebRemoteIpcBridge({ workspaceScope: 'all' }, controlResolvers, {
      readT3WatchSnapshot: () => ({ watches, updatedAt: 200 }),
    })
    const allWs = client(allScope)
    const allRes = await invoke(allWs, 'personal-control-plane:get-t3-watch-snapshot')
    expect(allRes.ok).toBe(true)
    expect(allRes.value.watches.map((item: { threadId: string }) => item.threadId)).toEqual(['t-1', 't-2'])
    expect(allRes.value.watches.every((item: Record<string, unknown>) => !('worktreePath' in item))).toBe(true)
    allWs.emit('close', 1000, Buffer.from('test complete'))
  })

  test('get-project-graph validates workspaceSlug, denies out-of-scope before loading, and strips t3Watches worktreePath', async () => {
    let calls = 0
    let lastRequest: unknown
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      loadProjectGraph: async (request) => {
        calls++
        lastRequest = request
        if (request.refreshRemote) {
          return { exists: false, workspaceSlug: request.workspaceSlug }
        }
        return {
          exists: true,
          workspaceSlug: request.workspaceSlug,
          t3Watches: [
            { threadId: 't-1', parentSessionId: 's-1', title: 'ok', worktreePath: '/secret/wt-1', registeredAt: 1 },
            { threadId: 't-2', parentSessionId: 's-2', title: 'no', worktreePath: '/secret/wt-2', registeredAt: 2 },
          ],
        }
      },
    })
    const ws = client(bridge)
    expect((await invoke(ws, 'personal-control-plane:get-project-graph', [])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:get-project-graph', [{ workspaceSlug: '   ' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:get-project-graph', [{ workspaceSlug: 'unknown' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:get-project-graph', [{ workspaceSlug: 'beta' }])).error.denied).toBe(true)
    expect(calls).toBe(0)

    const allowed = await invoke(ws, 'personal-control-plane:get-project-graph', [{ workspaceSlug: 'alpha', refreshRemote: false }])
    expect(allowed.ok).toBe(true)
    expect(calls).toBe(1)
    expect(lastRequest).toEqual({ workspaceSlug: 'alpha', refreshRemote: false })
    expect(allowed.value.t3Watches).toEqual([{ threadId: 't-1', parentSessionId: 's-1', title: 'ok', registeredAt: 1 }])
    expect(allowed.value.t3Watches[0]).not.toHaveProperty('worktreePath')

    const noWatches = await invoke(ws, 'personal-control-plane:get-project-graph', [{ workspaceSlug: 'alpha', refreshRemote: true }])
    expect(noWatches.ok).toBe(true)
    expect(noWatches.value).toEqual({ exists: false, workspaceSlug: 'alpha' })
    expect('t3Watches' in noWatches.value).toBe(false)
    ws.emit('close', 1000, Buffer.from('test complete'))

    let allowedWs = ['ws-1']
    const revokingBridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: allowedWs }, controlResolvers, {
      loadProjectGraph: async (request) => {
        allowedWs.length = 0
        return { exists: true, workspaceSlug: request.workspaceSlug, t3Watches: [] }
      },
    })
    const revWs = client(revokingBridge)
    expect((await invoke(revWs, 'personal-control-plane:get-project-graph', [{ workspaceSlug: 'alpha' }])).error.denied).toBe(true)
    revWs.emit('close', 1000, Buffer.from('test complete'))
  })

  test('get-state filters pinned/dismissed when scoped and returns full state when workspaceScope is all', async () => {
    const rawState = {
      version: 1 as const,
      pinnedSessionIds: ['s-1', 's-2', 'missing'],
      dismissedReviewKeys: { 's-1': 11, 's-2': 22, missing: 33 },
    }
    const scoped = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      getControlPlaneState: () => rawState,
    })
    const ws = client(scoped)
    const res = await invoke(ws, 'personal-control-plane:get-state')
    expect(res.ok).toBe(true)
    expect(res.value).toEqual({
      version: 1,
      pinnedSessionIds: ['s-1'],
      dismissedReviewKeys: { 's-1': 11 },
    })
    ws.emit('close', 1000, Buffer.from('test complete'))

    const allScope = new WebRemoteIpcBridge({ workspaceScope: 'all' }, controlResolvers, {
      getControlPlaneState: () => rawState,
    })
    const allWs = client(allScope)
    const allRes = await invoke(allWs, 'personal-control-plane:get-state')
    expect(allRes.ok).toBe(true)
    expect(allRes.value).toEqual(rawState)
    allWs.emit('close', 1000, Buffer.from('test complete'))
  })

  test('update-state enforces valid action/key and authorized session while preserving unauthorized entries', async () => {
    let storeState = {
      version: 1 as const,
      pinnedSessionIds: ['s-2'],
      dismissedReviewKeys: { 's-2': 22 } as Record<string, number>,
    }
    let calls = 0
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      updateControlPlaneState: (input) => {
        calls++
        const next = {
          version: 1 as const,
          pinnedSessionIds: [...storeState.pinnedSessionIds],
          dismissedReviewKeys: { ...storeState.dismissedReviewKeys },
        }
        if (input.action === 'dismiss-review') next.dismissedReviewKeys[input.key] = 99
        if (input.action === 'restore-review') delete next.dismissedReviewKeys[input.key]
        if (input.action === 'toggle-pin-session') {
          next.pinnedSessionIds = next.pinnedSessionIds.includes(input.key)
            ? next.pinnedSessionIds.filter((id) => id !== input.key)
            : [...next.pinnedSessionIds, input.key]
        }
        storeState = next
        return next
      },
    })
    const ws = client(bridge)
    expect((await invoke(ws, 'personal-control-plane:update-state', [null])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:update-state', [{ action: 'delete-all', key: 's-1' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:update-state', [{ action: 'dismiss-review', key: '   ' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:update-state', [{ action: 'dismiss-review', key: 's-2' }])).error.denied).toBe(true)
    expect((await invoke(ws, 'personal-control-plane:update-state', [{ action: 'toggle-pin-session', key: 'missing' }])).error.denied).toBe(true)
    expect(calls).toBe(0)

    const pinned = await invoke(ws, 'personal-control-plane:update-state', [{ action: 'toggle-pin-session', key: 's-1' }])
    expect(pinned.ok).toBe(true)
    expect(pinned.value).toEqual({ version: 1, pinnedSessionIds: ['s-1'], dismissedReviewKeys: {} })
    expect(storeState.pinnedSessionIds).toEqual(['s-2', 's-1'])
    expect(storeState.dismissedReviewKeys).toEqual({ 's-2': 22 })

    const dismissed = await invoke(ws, 'personal-control-plane:update-state', [{ action: 'dismiss-review', key: 's-1' }])
    expect(dismissed.ok).toBe(true)
    expect(dismissed.value).toEqual({ version: 1, pinnedSessionIds: ['s-1'], dismissedReviewKeys: { 's-1': 99 } })
    expect(storeState.dismissedReviewKeys).toEqual({ 's-2': 22, 's-1': 99 })

    const restored = await invoke(ws, 'personal-control-plane:update-state', [{ action: 'restore-review', key: 's-1' }])
    expect(restored.ok).toBe(true)
    expect(restored.value).toEqual({ version: 1, pinnedSessionIds: ['s-1'], dismissedReviewKeys: {} })
    expect(storeState.dismissedReviewKeys).toEqual({ 's-2': 22 })
    expect(calls).toBe(3)
    ws.emit('close', 1000, Buffer.from('test complete'))
  })

  test('get-state filters linkedNodeSessions by workspace slug and allowed session ids', async () => {
    const rawState = {
      version: 1 as const,
      pinnedSessionIds: ['s-1'],
      dismissedReviewKeys: {},
      linkedNodeSessions: {
        'alpha::node-1': ['s-1', 's-2', 'missing'],
        'alpha::node-empty': ['s-2'],
        'beta::node-2': ['s-2'],
        'unknown::node-3': ['s-1'],
        'invalid-key': ['s-1'],
      },
    }
    const scoped = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      getControlPlaneState: () => rawState,
    })
    const ws = client(scoped)
    const res = await invoke(ws, 'personal-control-plane:get-state')
    expect(res.ok).toBe(true)
    expect(res.value).toEqual({
      version: 1,
      pinnedSessionIds: ['s-1'],
      dismissedReviewKeys: {},
      linkedNodeSessions: {
        'alpha::node-1': ['s-1'],
      },
    })
    ws.emit('close', 1000, Buffer.from('test complete'))

    // 全部节点被过滤掉时不保留空的 linkedNodeSessions 字段
    const emptyScoped = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      getControlPlaneState: () => ({
        version: 1 as const,
        pinnedSessionIds: [],
        dismissedReviewKeys: {},
        linkedNodeSessions: { 'beta::node-2': ['s-2'], 'alpha::only-s2': ['s-2'] },
      }),
    })
    const emptyWs = client(emptyScoped)
    const emptyRes = await invoke(emptyWs, 'personal-control-plane:get-state')
    expect(emptyRes.ok).toBe(true)
    expect('linkedNodeSessions' in emptyRes.value).toBe(false)
    emptyWs.emit('close', 1000, Buffer.from('test complete'))

    const allScope = new WebRemoteIpcBridge({ workspaceScope: 'all' }, controlResolvers, {
      getControlPlaneState: () => rawState,
    })
    const allWs = client(allScope)
    const allRes = await invoke(allWs, 'personal-control-plane:get-state')
    expect(allRes.ok).toBe(true)
    expect(allRes.value).toEqual(rawState)
    allWs.emit('close', 1000, Buffer.from('test complete'))
  })

  test('update-state enforces nodeKey format, workspace/session scope, and rejects cross-workspace links', async () => {
    let storeState: {
      version: 1
      pinnedSessionIds: string[]
      dismissedReviewKeys: Record<string, number>
      linkedNodeSessions?: Record<string, string[]>
    } = {
      version: 1,
      pinnedSessionIds: [],
      dismissedReviewKeys: {},
      linkedNodeSessions: {
        'beta::node-b': ['s-2'],
      },
    }
    const receivedInputs: unknown[] = []
    const bridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1'] }, controlResolvers, {
      updateControlPlaneState: (input) => {
        receivedInputs.push(input)
        const next = {
          version: 1 as const,
          pinnedSessionIds: [...storeState.pinnedSessionIds],
          dismissedReviewKeys: { ...storeState.dismissedReviewKeys },
          linkedNodeSessions: Object.fromEntries(
            Object.entries(storeState.linkedNodeSessions ?? {}).map(([k, v]) => [k, [...v]]),
          ),
        }
        if (input.action === 'link-node-session') {
          const existing = next.linkedNodeSessions[input.nodeKey] ?? []
          next.linkedNodeSessions[input.nodeKey] = [input.sessionId, ...existing.filter((id) => id !== input.sessionId)]
        }
        if (input.action === 'unlink-node-session') {
          const remaining = (next.linkedNodeSessions[input.nodeKey] ?? []).filter((id) => id !== input.sessionId)
          if (remaining.length > 0) next.linkedNodeSessions[input.nodeKey] = remaining
          else delete next.linkedNodeSessions[input.nodeKey]
        }
        storeState = next
        return next
      },
    })
    const ws = client(bridge)

    // 非法 nodeKey / sessionId
    for (const bad of [
      { action: 'link-node-session', nodeKey: 'no-sep', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: 'alpha::a::b', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: 'alpha::  ', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: '::node-1', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: 'alpha::bad\nnode', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: 'alpha::constructor', sessionId: 's-1' },
      { action: 'link-node-session', nodeKey: 'alpha::node-1', sessionId: '   ' },
      { action: 'unlink-node-session', nodeKey: 'alpha::node-1', sessionId: '' },
      // 未授权工作区与会话
      { action: 'link-node-session', nodeKey: 'beta::node-b', sessionId: 's-2' },
      { action: 'unlink-node-session', nodeKey: 'beta::node-b', sessionId: 's-2' },
      { action: 'link-node-session', nodeKey: 'alpha::node-1', sessionId: 'missing' },
      { action: 'link-node-session', nodeKey: 'alpha::node-1', sessionId: 's-2' },
      { action: 'link-node-session', nodeKey: 'unknown::node-1', sessionId: 's-1' },
    ]) {
      expect((await invoke(ws, 'personal-control-plane:update-state', [bad])).error.denied).toBe(true)
    }
    expect(receivedInputs).toHaveLength(0)

    // 合法 link 与 unlink：仅透传白名单字段，保留未授权条目且响应已过滤
    const linked = await invoke(ws, 'personal-control-plane:update-state', [{
      action: 'link-node-session',
      nodeKey: 'alpha::node-1',
      sessionId: 's-1',
      extraField: 'should-drop',
    }])
    expect(linked.ok).toBe(true)
    expect(linked.value).toEqual({
      version: 1,
      pinnedSessionIds: [],
      dismissedReviewKeys: {},
      linkedNodeSessions: { 'alpha::node-1': ['s-1'] },
    })
    expect(storeState.linkedNodeSessions).toEqual({
      'beta::node-b': ['s-2'],
      'alpha::node-1': ['s-1'],
    })

    const unlinked = await invoke(ws, 'personal-control-plane:update-state', [{
      action: 'unlink-node-session',
      nodeKey: 'alpha::node-1',
      sessionId: 's-1',
    }])
    expect(unlinked.ok).toBe(true)
    expect('linkedNodeSessions' in unlinked.value).toBe(false)
    expect(storeState.linkedNodeSessions).toEqual({ 'beta::node-b': ['s-2'] })
    expect(receivedInputs).toEqual([
      { action: 'link-node-session', nodeKey: 'alpha::node-1', sessionId: 's-1' },
      { action: 'unlink-node-session', nodeKey: 'alpha::node-1', sessionId: 's-1' },
    ])
    ws.emit('close', 1000, Buffer.from('test complete'))

    // 两个工作区均已授权时，仍拒绝跨工作区错绑（alpha::node-1 <-> s-2）
    let crossCalls = 0
    const multiWsBridge = new WebRemoteIpcBridge({ allowedWorkspaceIds: ['ws-1', 'ws-2'] }, controlResolvers, {
      updateControlPlaneState: (input) => {
        crossCalls++
        return { version: 1, pinnedSessionIds: [], dismissedReviewKeys: {}, linkedNodeSessions: input.action === 'link-node-session' ? { [input.nodeKey]: [input.sessionId] } : undefined }
      },
    })
    const multiWs = client(multiWsBridge)
    expect((await invoke(multiWs, 'personal-control-plane:update-state', [{
      action: 'link-node-session',
      nodeKey: 'alpha::node-1',
      sessionId: 's-2',
    }])).error.denied).toBe(true)
    expect((await invoke(multiWs, 'personal-control-plane:update-state', [{
      action: 'unlink-node-session',
      nodeKey: 'beta::node-2',
      sessionId: 's-1',
    }])).error.denied).toBe(true)
    expect(crossCalls).toBe(0)
    multiWs.emit('close', 1000, Buffer.from('test complete'))
  })
})
