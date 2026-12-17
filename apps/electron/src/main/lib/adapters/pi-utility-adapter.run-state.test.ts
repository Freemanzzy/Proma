import { spawnSync } from 'node:child_process'
import { expect, mock, spyOn, test } from 'bun:test'
import { AGENT_RUNTIME_METHODS, type AgentRuntimeEvent } from '@proma/shared'
import type { PiAgentQueryOptions } from './pi-agent-adapter'
import { personalCanReleaseStaleRun } from '../personal-agent-run-state'

if (process.env.PROMA_UTILITY_RUN_STATE_TEST_FILE !== import.meta.path) {
  test('utility run state and drain barriers (isolated transport)', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], {
      env: { ...process.env, PROMA_UTILITY_RUN_STATE_TEST_FILE: import.meta.path },
      encoding: 'utf8', timeout: 60_000,
    })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 65_000)
} else {
  mock.module('electron', () => ({ MessageChannelMain: class {}, utilityProcess: {} }))
  const { PiUtilityAdapter } = await import('./pi-utility-adapter')
  const { AgentRuntimeClient } = await import('../agent-runtime-client')
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>(r => { resolve = r })
    return { promise, resolve }
  }
  const stale = Object.assign(new Error('Agent session is not active'), { code: 'agent.query.not_active' })
  function fixture(pauseAtYield = false) {
    let listener: ((event: AgentRuntimeEvent) => void) | undefined
    let queryId = ''
    const started = deferred()
    const stopEntered = deferred()
    const stopped = deferred()
    const calls: string[] = []
    function emit(method: string, payload?: unknown) {
      listener?.({ protocolVersion: 1, kind: 'event', bootId: 'synthetic', sessionId: 'owner', queryId, method, payload })
    }
    const onEvent = spyOn(AgentRuntimeClient.prototype, 'onEvent').mockImplementation(cb => { listener = cb; return () => { listener = undefined } })
    const call = spyOn(AgentRuntimeClient.prototype, 'call').mockImplementation((async (method: string, payload: any) => {
      calls.push(method)
      if (method === AGENT_RUNTIME_METHODS.QUERY_START) {
        queryId = payload.queryId
        if (pauseAtYield) emit(AGENT_RUNTIME_METHODS.EVENT_QUERY, { message: { type: 'assistant', message: { content: [] } } })
        started.resolve()
      }
      if (method === AGENT_RUNTIME_METHODS.QUERY_SEND_QUEUED_MESSAGE) throw stale
      if (method === AGENT_RUNTIME_METHODS.QUERY_ABORT) emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END)
      return { accepted: true, completed: true }
    }) as any)
    const stop = spyOn(AgentRuntimeClient.prototype, 'stop').mockImplementation(async () => { stopEntered.resolve(); await stopped.promise })
    const adapter = new PiUtilityAdapter()
    const options = { sessionId: 'owner', prompt: 'synthetic', piAgentDir: 'synthetic', piSessionDir: 'synthetic', apiKey: 'synthetic-not-a-credential', systemPrompt: 'synthetic', permissionMode: 'bypassPermissions' } as PiAgentQueryOptions
    let error: unknown
    const iterator = adapter.query(options)[Symbol.asyncIterator]()
    const run = (async () => {
      try {
        if (pauseAtYield) await iterator.next()
        else while (!(await iterator.next()).done) {}
      } catch (e) { error = e }
    })()
    return { adapter, options, started, stopEntered, stopped, calls, emit, run, iterator, get error() { return error },
      cleanup() { call.mockRestore(); stop.mockRestore(); onEvent.mockRestore() } }
  }

  test('rejected queue RPC while a tool/query is alive cannot release admission or launch another utility', async () => {
    const f = fixture()
    try {
      await f.started.promise
      await expect(f.adapter.sendQueuedMessage('owner', { type: 'user', message: { role: 'user', content: 'follow-up' }, parent_tool_use_id: null, session_id: 'owner' })).rejects.toThrow('Agent session is not active')
      expect(personalCanReleaseStaleRun(stale, f.adapter, 'owner', 1, 1)).toBe(false)
      await expect(f.adapter.query(f.options)[Symbol.asyncIterator]().next()).rejects.toThrow('会话正在启动或运行中')
      expect(f.calls.filter(c => c === AGENT_RUNTIME_METHODS.QUERY_START)).toHaveLength(1)
      const abort = f.adapter.abort('owner')
      await f.stopEntered.promise
      expect(f.adapter.getActiveSessionIds()).toEqual(['owner'])
      f.stopped.resolve()
      await abort; await f.run
      expect(f.adapter.getActiveSessionIds()).toEqual([])
      expect(f.calls.filter(c => c === AGENT_RUNTIME_METHODS.QUERY_ABORT)).toHaveLength(1)
    } finally { f.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END); f.stopped.resolve(); await f.run; f.cleanup() }
  })

  test('crashed utility remains busy until shutdown is drained, then true stale state is releasable', async () => {
    const f = fixture()
    try {
      await f.started.promise
      f.emit(AGENT_RUNTIME_METHODS.EVENT_CRASHED, { code: 'runtime.process_exit', message: 'synthetic process exited' })
      await f.stopEntered.promise
      expect(f.adapter.getActiveSessionIds()).toEqual(['owner'])
      expect(personalCanReleaseStaleRun(stale, f.adapter, 'owner', 1, 1)).toBe(false)
      f.stopped.resolve(); await f.run
      expect(String(f.error)).toContain('synthetic process exited')
      expect(personalCanReleaseStaleRun(stale, f.adapter, 'owner', 1, 1)).toBe(true)
    } finally { f.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END); f.stopped.resolve(); await f.run; f.cleanup() }
  })

  test('Stop retires an abandoned iterator paused at yield, even when its runtime already emitted END', async () => {
    const f = fixture(true)
    try {
      await f.run
      f.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END)
      expect(f.adapter.getActiveSessionIds()).toEqual(['owner'])
      const abort = f.adapter.abort('owner')
      await f.stopEntered.promise
      expect(f.adapter.getActiveSessionIds()).toEqual(['owner'])
      f.stopped.resolve(); await abort
      expect(f.adapter.getActiveSessionIds()).toEqual([])
      await f.iterator.return?.()
      expect(f.calls.filter(c => c === AGENT_RUNTIME_METHODS.QUERY_ABORT)).toHaveLength(1)
    } finally { f.stopped.resolve(); await f.iterator.return?.(); f.cleanup() }
  })

  test('normal query end retains its lifecycle witness through utility stop, not just iterator completion', async () => {
    const f = fixture()
    try {
      await f.started.promise
      f.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END)
      await f.stopEntered.promise
      expect(f.adapter.getActiveSessionIds()).toEqual(['owner'])
      await expect(f.adapter.query(f.options)[Symbol.asyncIterator]().next()).rejects.toThrow('会话正在启动或运行中')
      f.stopped.resolve(); await f.run
      expect(f.adapter.getActiveSessionIds()).toEqual([])
    } finally { f.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END); f.stopped.resolve(); await f.run; f.cleanup() }
  })
}
