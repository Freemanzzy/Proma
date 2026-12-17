import { spawnSync } from 'node:child_process'
import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool, ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, Model } from '@earendil-works/pi-ai/compat'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { Type } from 'typebox'
import { PiAgentAdapter, type PiAgentQueryOptions } from './pi-agent-adapter'

// Other suites replace the SDK globally. Exercise the actual Pi prompt/tool lifecycle in isolation.
if (process.env.PROMA_RUN_STATE_TEST_FILE !== import.meta.path) {
  test('real SDK long-tool run state (isolated, synthetic model)', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], {
      env: { ...process.env, PROMA_RUN_STATE_TEST_FILE: import.meta.path },
      encoding: 'utf8', timeout: 60_000,
    })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 65_000)
} else {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
  }
  function fixture(holdAbortDrain = false, realBash = false) {
    const base = mkdtempSync(join(tmpdir(), 'proma-run-state-'))
    const pidFile = join(base, 'synthetic-tool.pid')
    mkdirSync(join(base, 'agent'))
    const entered = deferred()
    const release = deferred()
    const stopped = deferred()
    const abortDrain = deferred()
    let toolSettled = false
    const requests: any[] = []
    let toolSignal: AbortSignal | undefined
    let runtimes = 0
    const runtimeSpy = spyOn(ModelRuntime, 'create').mockImplementation(async () => {
      runtimes++
      let model: Model<any>
      let calls = 0
      return {
        registerProvider(provider: string, config: any) { model = { ...config.models[0], provider } },
        getModel: () => model,
        getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
        streamSimple(_model: unknown, context: unknown) {
          requests.push(structuredClone(context))
          const first = calls++ === 0
          const stream = createAssistantMessageEventStream()
          const message: AssistantMessage = {
            role: 'assistant', api: model.api, provider: model.provider, model: model.id,
            content: first ? [{ type: 'toolCall', id: 'hold-call', name: realBash ? 'bash' : 'hold', arguments: realBash ? { command: `printf '%s' \"$$\" > '${pidFile}'; sleep 60` } : {} }] : [{ type: 'text', text: 'synthetic done' }],
            stopReason: first ? 'toolUse' : 'stop', timestamp: Date.now(),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          }
          stream.push({ type: 'done', reason: message.stopReason as 'toolUse' | 'stop', message })
          stream.end(message)
          return stream
        },
      } as unknown as ModelRuntime
    })
    const adapter = new PiAgentAdapter()
    const options: PiAgentQueryOptions = {
      sessionId: 'synthetic-owner', prompt: 'original prompt', model: 'synthetic-model', cwd: base,
      apiKey: 'synthetic-not-a-credential', provider: 'anthropic', baseUrl: 'https://synthetic.invalid',
      systemPrompt: 'Synthetic system', permissionMode: 'bypassPermissions',
      piAgentDir: join(base, 'agent'), piSessionDir: join(base, 'sessions'), thinkingLevel: 'off', maxTurns: 8,
      customTools: [defineTool({ name: 'hold', label: 'Hold', description: 'Synthetic long tool', parameters: Type.Object({}),
        async execute(_id, _input, signal) {
          toolSignal = signal
          const onAbort = () => stopped.resolve()
          signal?.addEventListener('abort', onAbort, { once: true })
          entered.resolve()
          try {
            await Promise.race([release.promise, stopped.promise])
            if (holdAbortDrain && signal?.aborted) await abortDrain.promise
            return { content: [{ type: 'text', text: 'tool settled' }], details: {} }
          } finally { toolSettled = true; signal?.removeEventListener('abort', onAbort) }
        },
      })],
    }
    return { adapter, options, entered, release, stopped, abortDrain, pidFile, requests, get toolSettled() { return toolSettled }, get toolSignal() { return toolSignal }, get runtimes() { return runtimes },
      cleanup() { adapter.dispose(); runtimeSpy.mockRestore(); rmSync(base, { recursive: true, force: true }) } }
  }

  for (const priority of ['now', 'next'] as const) {
    test(`long tool + ${priority} message stays in the same real Pi run`, async () => {
      const f = fixture()
      const run = (async () => { for await (const _message of f.adapter.query(f.options)) {} })()
      try {
        await f.entered.promise
        expect(f.adapter.getActiveSessionIds()).toEqual(['synthetic-owner'])
        await expect(f.adapter.query(f.options)[Symbol.asyncIterator]().next()).rejects.toThrow('会话正在启动或运行中')
        await f.adapter.sendQueuedMessage('synthetic-owner', { type: 'user', message: { role: 'user', content: 'follow-up during tool' }, parent_tool_use_id: null, session_id: 'synthetic-owner', priority })
        expect(f.runtimes).toBe(1)
        expect(f.requests).toHaveLength(1)
        f.release.resolve()
        await run
        expect(JSON.stringify(f.requests.slice(1))).toContain('follow-up during tool')
        expect(f.runtimes).toBe(1)
        expect(f.adapter.getActiveSessionIds()).toEqual([])
      } finally { f.release.resolve(); await run; f.cleanup() }
    })
  }

  test('Stop aborts the real in-flight tool and drains its run', async () => {
    const f = fixture()
    const run = (async () => { for await (const _message of f.adapter.query(f.options)) {} })()
    try {
      await f.entered.promise
      f.adapter.abort('synthetic-owner')
      await run
      expect(f.toolSignal?.aborted).toBe(true)
      expect(f.runtimes).toBe(1)
      expect(f.adapter.getActiveSessionIds()).toEqual([])
    } finally { f.release.resolve(); await run; f.cleanup() }
  })

  test('Stop terminates a real long-running Bash process without contacting a model', async () => {
    const f = fixture(false, true)
    const run = (async () => { for await (const _message of f.adapter.query(f.options)) {} })()
    try {
      const deadline = Date.now() + 3_000
      while (!existsSync(f.pidFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      expect(existsSync(f.pidFile)).toBe(true)
      const pid = Number(readFileSync(f.pidFile, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      f.adapter.abort('synthetic-owner')
      await run
      let alive = true
      try { process.kill(pid, 0) } catch { alive = false }
      expect(alive).toBe(false)
      expect(f.adapter.getActiveSessionIds()).toEqual([])
    } finally { f.adapter.abort('synthetic-owner'); await run; f.cleanup() }
  }, 10_000)

  test('closing the iterator aborts/drains prompt work instead of disposing its only Stop handle', async () => {
    const f = fixture(true)
    const iterator = f.adapter.query(f.options)[Symbol.asyncIterator]()
    try {
      // The assistant tool call is emitted before the tool completes; do not request the next result.
      while (true) {
        const next = await iterator.next()
        if (next.done) throw new Error('synthetic tool was not started')
        if (JSON.stringify(next.value).includes('hold-call')) break
      }
      await f.entered.promise
      let closed = false
      const closing = iterator.return?.().then(() => { closed = true })
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(f.toolSignal?.aborted).toBe(true)
      expect(closed).toBe(false)
      expect(f.toolSettled).toBe(false)
      f.abortDrain.resolve()
      await closing
      expect(f.toolSettled).toBe(true)
      expect(f.adapter.getActiveSessionIds()).toEqual([])
    } finally { f.release.resolve(); f.abortDrain.resolve(); await iterator.return?.(); f.cleanup() }
  })
}
