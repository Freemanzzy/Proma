import { spawnSync } from 'node:child_process'
import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { chmod, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'

if (process.env.PROMA_T3_STOP_INTEGRATION_FILE !== import.meta.path) {
  test('desktop/remote Stop reaches a fake CLI + OAuth-protected MCP, without model or real data', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], { env: { ...process.env, PROMA_T3_STOP_INTEGRATION_FILE: import.meta.path }, encoding: 'utf8', timeout: 60_000 })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 65_000)
} else {
  const home = mkdtempSync(join(os.tmpdir(), 'proma-t3-stop-integration-'))
  process.env.HOME = home
  delete process.env.PROMA_DEV_DATA_DIR_NAME
  delete process.env.PROMA_AGENT_RUNTIME
  Object.defineProperty(process, 'resourcesPath', { value: home, configurable: true })
  mock.module('node:os', () => ({ ...os, homedir: () => home }))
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
  let aborts = 0
  class SyntheticAdapter {
    async *query() { throw new Error('No model may run in this integration') }
    getActiveSessionIds() { return [] }
    abort() { aborts++ }
    dispose() {}
  }
  mock.module('./adapters/pi-utility-adapter', () => ({ PiUtilityAdapter: SyntheticAdapter }))
  const { createPersonalT3StopSync } = await import('./personal-t3-stop-sync')
  const { createPersonalT3WatchController } = await import('./personal-t3-watch')
  const { createT3WatchStorage, queryT3Thread } = await import('./personal-t3-watch-io')
  let requests = 0
  let calls = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.headers.get('Authorization') !== 'Bearer synthetic-stop-token') return new Response('Unauthorized', { status: 401 })
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const b = await req.json() as any
    if (b.id === undefined) return new Response(null, { status: 202 })
    requests++
    const result = b.method === 'initialize' ? { protocolVersion: b.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : b.method === 'tools/list' ? { tools: [{ name: 't3_thread_interrupt', inputSchema: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'], additionalProperties: false } }] }
      : (() => { expect(b.method).toBe('tools/call'); expect(b.params.name).toBe('t3_thread_interrupt'); expect(['mcp:desktop', 'mcp:web-remote']).toContain(b.params.arguments.threadId); calls++; return { content: [{ type: 'text', text: 'fixture only' }] } })()
    return Response.json({ jsonrpc: '2.0', id: b.id, result })
  } })
  const executable = join(home, 't3')
  await writeFile(executable, `#!/usr/bin/env node\nconst id=process.argv[4];if(process.argv[2]!=='thread'||process.argv[3]!=='show')process.exit(2);console.log(JSON.stringify({thread:{threadId:id,title:'fixture',status:'running',activeRunId:'run:fixture',runCount:1,pendingRequestCount:0,archived:false}}))`)
  await chmod(executable, 0o700)
  const notices: string[] = []
  const cancelled: string[] = []
  const controller = createPersonalT3WatchController({ enabled: () => true, allowed: () => true,
    ...createT3WatchStorage(join(home, 'watches.json')), query: id => queryT3Thread(id, { resolve: async () => executable }), notify: n => notices.push(n.id), cancelNotice: id => cancelled.push(id) })
  const feedback: string[] = []
  const sync = createPersonalT3StopSync({ enabled: () => true, allowed: () => true, take: id => controller.takeForUserStop(id),
    query: id => queryT3Thread(id, { resolve: async () => executable }), connection: async () => ({ url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: 'Bearer synthetic-stop-token' } }), feedback: (_id, outcomes) => feedback.push(...outcomes) })
  const work: Promise<void>[] = []
  mock.module('./personal-t3-stop-sync-service', () => ({ requestPersonalT3StopSync: (id: string, user: boolean, report?: Parameters<typeof sync>[2]) => { const p = sync(id, user, report); work.push(p); return p } }))
  const service = await import('./agent-service')
  try {
    for (const source of ['desktop', 'web-remote']) test(`${source}: actual service Stop returns before CLI/MCP and detaches only owned watch`, async () => {
      const sessionId = `fixture-${source}`
      await controller.action(sessionId, { action: 'add', threadIds: [`mcp:${source}`] })
      await controller.action('other', { action: 'add', threadIds: ['mcp:other'] })
      const before = calls
      const results: unknown[] = []
      expect(service.stopAgent(sessionId, true, outcomes => { results.push(outcomes) })).toBeUndefined()
      expect(calls).toBe(before)
      await Promise.all(work)
      expect(calls).toBe(before + 1)
      expect(results).toEqual([['interrupted']])
      expect(await controller.action(sessionId, { action: 'list' })).toEqual([])
      expect(await controller.action('other', { action: 'list' })).toHaveLength(1)
      await controller.tick()
      expect(notices).toEqual([])
    })
    test('programmatic Stop never calls T3', async () => {
      await controller.action('programmatic', { action: 'add', threadIds: ['mcp:no-stop'] })
      const before = calls
      service.stopAgent('programmatic')
      await Promise.all(work)
      expect(calls).toBe(before)
      expect(await controller.action('programmatic', { action: 'list' })).toHaveLength(1)
      expect(aborts).toBeGreaterThan(0)
      expect(requests).toBe(6)
      expect(feedback).toEqual(['interrupted', 'interrupted'])
    })
  } finally {
    // bun executes registered tests after module evaluation.
    const { afterAll } = await import('bun:test')
    afterAll(() => { controller.stop(); server.stop(true); rmSync(home, { recursive: true, force: true }) })
  }
}
