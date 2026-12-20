import { spawnSync } from 'node:child_process'
import { expect, mock, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, Model } from '@earendil-works/pi-ai/compat'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { Type } from 'typebox'
import { PiAgentAdapter, type PiAgentQueryOptions } from './pi-agent-adapter'
import { appendPersonalMainLog, setPersonalInfoSink } from '../personal-log-writer'
import { AGENT_RUNTIME_METHODS, type AgentRuntimeEvent } from '@proma/shared'

// Repository tests mock the SDK globally. Keep this proof in a clean process,
// with a synthetic model transport and exclusively temporary SDK artifacts.
if (process.env.PROMA_CHECKPOINT_TEST_FILE !== import.meta.path) {
  test('real SDK delegation checkpoint persistence (isolated process)', () => {
    const child = spawnSync(process.execPath, ['test', import.meta.path], {
      env: { ...process.env, PROMA_CHECKPOINT_TEST_FILE: import.meta.path },
      encoding: 'utf8', timeout: 60_000,
    })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.error) throw child.error
    expect(child.status).toBe(0)
  }, 65_000)
} else {
  test('utility boundary carries settings and logs two nearby runs without personal-log deduplication', async () => {
    // No Electron process/port is started: only exercise the real facade's RPC
    // serialization and event-to-personal-log path, with stubbed transport.
    mock.module('electron', () => ({ MessageChannelMain: class {}, utilityProcess: {} }))
    const { PiUtilityAdapter } = await import('./pi-utility-adapter')
    const { AgentRuntimeClient } = await import('../agent-runtime-client')
    const base = mkdtempSync(join(tmpdir(), 'proma-checkpoint-log-'))
    const logPath = join(base, 'main.log')
    let listener: ((event: AgentRuntimeEvent) => void) | undefined
    const eventSpy = spyOn(AgentRuntimeClient.prototype, 'onEvent').mockImplementation(callback => {
      listener = callback; return () => { listener = undefined }
    })
    const stopSpy = spyOn(AgentRuntimeClient.prototype, 'stop').mockResolvedValue(undefined)
    const startPayloads: any[] = []
    const callSpy = spyOn(AgentRuntimeClient.prototype, 'call').mockImplementation((async (method: string, payload: any) => {
      if (method === AGENT_RUNTIME_METHODS.QUERY_START) {
        startPayloads.push(payload)
        for (const event of [
          'delegation-checkpoint',
          'delegation-checkpoint-followed',
          'delegation-gate-blocked',
          'delegation-gate-self',
          'delegation-gate-delegated',
        ]) {
          listener?.({
            protocolVersion: 1,
            kind: 'event',
            bootId: 'synthetic',
            queryId: payload.queryId,
            method: AGENT_RUNTIME_METHODS.EVENT_QUERY_LOG,
            payload: {
              event,
              fields: {
                session: 'abcdefgh',
                ...(event === 'delegation-checkpoint' ? { tools: 20, edits: 1 } : {}),
                ...(event === 'delegation-gate-blocked' ? { tool: 'write' } : {}),
              },
            },
          })
        }
        listener?.({ protocolVersion: 1, kind: 'event', bootId: 'synthetic', queryId: payload.queryId, method: AGENT_RUNTIME_METHODS.EVENT_QUERY_END })
      }
      return { accepted: true }
    }) as any)
    const adapter = new PiUtilityAdapter()
    try {
      setPersonalInfoSink((scope, message) => appendPersonalMainLog(logPath, 'info', new Date('2026-12-06T15:00:00Z'), undefined, undefined, { name: 'Info', scope, message }))
      const options: PiAgentQueryOptions = {
        sessionId: 'abcdefgh-owner', prompt: 'synthetic private prompt', model: 'synthetic', provider: 'anthropic',
        apiKey: 'synthetic-not-a-credential', systemPrompt: 'synthetic system', permissionMode: 'bypassPermissions',
        piAgentDir: base, piSessionDir: base, delegationCheckpoint: { enabled: true, toolCalls: 20 },
      }
      for (let run = 0; run < 2; run++) for await (const _message of adapter.query(options)) { /* drain */ }
      expect(startPayloads.map(p => p.input.delegationCheckpoint)).toEqual(Array(2).fill({ enabled: true, toolCalls: 20 }))
      const lines = readFileSync(logPath, 'utf8').trim().split('\n')
      expect(lines).toHaveLength(10)
      expect(lines.filter(line => line.includes('event=delegation-checkpoint session=abcdefgh tools=20 edits=1'))).toHaveLength(2)
      expect(lines.filter(line => line.includes('event=delegation-checkpoint-followed session=abcdefgh'))).toHaveLength(2)
      expect(lines.filter(line => line.includes('event=delegation-gate-blocked session=abcdefgh tool=write'))).toHaveLength(2)
      expect(lines.filter(line => line.includes('event=delegation-gate-self session=abcdefgh'))).toHaveLength(2)
      expect(lines.filter(line => line.includes('event=delegation-gate-delegated session=abcdefgh'))).toHaveLength(2)
      expect(lines.every(line => line.includes('run='))).toBe(true)
      expect(lines.join('\n')).not.toContain('synthetic private prompt')
    } finally {
      setPersonalInfoSink(null); callSpy.mockRestore(); stopSpy.mockRestore(); eventSpy.mockRestore()
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('new result is persisted and reaches the provider without rewriting system or existing JSONL/message bytes', async () => {
    const base = mkdtempSync(join(tmpdir(), 'proma-checkpoint-'))
    const root = join(base, 'project')
    mkdirSync(root); mkdirSync(join(base, 'agent'))
    writeFileSync(join(root, 'file.txt'), 'synthetic content')
    const delegate = 'mcp__collaboration__delegate_agent'
    const plans = [['read'], ['write', ...Array(18).fill('read'), 'synthetic_fail', delegate], ['write', 'unknown_tool']]
    const requests: any[][] = []
    const logs: unknown[][] = []
    let sessionFile: string | undefined
    let prefixAtTrigger: Buffer | undefined
    const runtimeSpy = spyOn(ModelRuntime, 'create').mockImplementation(async () => {
      const round = requests.length
      const captured: any[] = []
      requests.push(captured)
      let model: Model<any>
      let count = 0
      return {
        registerProvider(provider: string, config: any) { model = { ...config.models[0], provider } },
        getModel: () => model,
        getAvailableSnapshot: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple(_model: unknown, context: unknown) {
          captured.push(structuredClone(context))
          const name = plans[round]![count++]
          const args: Record<string, string> = name === 'read' ? { path: join(root, 'file.txt') }
            : name === 'write' ? { path: join(root, 'new.txt'), content: 'synthetic write' } : {}
          const stream = createAssistantMessageEventStream()
          const message: AssistantMessage = {
            role: 'assistant', api: model.api, provider: model.provider, model: model.id,
            content: name ? [{ type: 'toolCall', id: `call-${round}-${count}`, name, arguments: args }] : [{ type: 'text', text: 'synthetic done' }],
            stopReason: name ? 'toolUse' : 'stop', timestamp: Date.now(),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          }
          stream.push({ type: 'done', reason: message.stopReason as 'toolUse' | 'stop', message })
          stream.end(message)
          return stream
        },
      } as unknown as ModelRuntime
    })
    const adapter = new PiAgentAdapter()
    try {
      let resumeSessionId: string | undefined
      const options: PiAgentQueryOptions = {
        sessionId: 'synthetic-owner', prompt: 'Synthetic request', model: 'synthetic-model', cwd: root,
        apiKey: 'synthetic-test-not-a-credential', provider: 'anthropic', baseUrl: 'https://synthetic.invalid',
        systemPrompt: 'STABLE SYNTHETIC SYSTEM', permissionMode: 'bypassPermissions',
        piAgentDir: join(base, 'agent'), piSessionDir: join(base, 'sessions'), thinkingLevel: 'off', maxTurns: 50,
        delegationCheckpoint: { enabled: true, toolCalls: 20 },
        customTools: [
          defineTool({ name: 'synthetic_fail', label: 'Synthetic failure', description: 'Test only', parameters: Type.Object({}),
            async execute() { prefixAtTrigger = readFileSync(sessionFile!); throw new Error('synthetic tool failure') } }),
          defineTool({ name: delegate, label: 'Synthetic delegation', description: 'Test only', parameters: Type.Object({}),
            async execute() { return { content: [{ type: 'text', text: 'synthetic delegated' }], details: {} } } }),
        ],
        onSessionId(id, file) { resumeSessionId = id; sessionFile = file },
        onDiagnosticEvent(event, fields) { if (event.startsWith('delegation-checkpoint')) logs.push([event, fields]) },
      }
      for await (const _message of adapter.query(options)) { /* prime real artifact */ }
      const oldBytes = readFileSync(sessionFile!)
      const oldMessages = SessionManager.open(sessionFile!).getBranch().filter(e => e.type === 'message').map(e => JSON.stringify(e.message))
      const uiMessages: unknown[] = []
      for await (const message of adapter.query({ ...options, resumeSessionId })) uiMessages.push(message)
      const newBytes = readFileSync(sessionFile!)
      expect(newBytes.subarray(0, oldBytes.length).equals(oldBytes)).toBe(true)
      expect(prefixAtTrigger).toBeDefined()
      expect(newBytes.subarray(0, prefixAtTrigger!.length).equals(prefixAtTrigger!)).toBe(true)
      const branch = SessionManager.open(sessionFile!).getBranch().filter(e => e.type === 'message')
      expect(branch.slice(0, oldMessages.length).map(e => JSON.stringify(e.message))).toEqual(oldMessages)
      const checkpointEntries = branch.filter(e => JSON.stringify(e.message).includes('【Proma 委派检查点】'))
      expect(checkpointEntries).toHaveLength(1)
      expect(checkpointEntries[0]!.message).toMatchObject({ role: 'toolResult', toolName: 'synthetic_fail', isError: true })
      expect(JSON.stringify(checkpointEntries[0]!.message)).toContain('本轮已调用工具 20 次，其中修改文件 1 次')
      expect(JSON.stringify(uiMessages)).toContain('【Proma 委派检查点】')
      const before = requests[1]![19]!.messages
      const after = requests[1]![20]!.messages
      expect(after.slice(0, before.length)).toEqual(before)
      expect(JSON.stringify(after)).toContain('【Proma 委派检查点】')
      for (const request of requests.flat()) {
        const system = request.messages.filter((m: any) => m.role === 'system')
        expect(system).toEqual(requests[0]![0]!.messages.filter((m: any) => m.role === 'system'))
      }
      expect(logs).toEqual([
        ['delegation-checkpoint', { session: 'syntheti', tools: 20, edits: 1 }],
        ['delegation-checkpoint-followed', { session: 'syntheti' }],
      ])
      // Same owner, fresh query and lower threshold: old delegation/counts must not leak.
      for await (const _message of adapter.query({ ...options, resumeSessionId, delegationCheckpoint: { enabled: true, toolCalls: 2 } })) { /* drain */ }
      expect(logs[2]).toEqual(['delegation-checkpoint', { session: 'syntheti', tools: 2, edits: 1 }])
      const unknown = SessionManager.open(sessionFile!).getBranch().find(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === 'unknown_tool')
      expect(unknown?.type === 'message' && unknown.message).toMatchObject({ role: 'toolResult', isError: true })
      expect(JSON.stringify(unknown)).toContain('本轮已调用工具 2 次，其中修改文件 1 次')
    } finally {
      adapter.dispose(); runtimeSpy.mockRestore(); rmSync(base, { recursive: true, force: true })
    }
  })

  test('pre-write gate blocks code writes until confirm_self_execution or delegation, exempts docs, and keeps prompt cache stable', async () => {
    const base = mkdtempSync(join(tmpdir(), 'proma-prewrite-gate-'))
    const root = join(base, 'project')
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'memory'), { recursive: true })
    mkdirSync(join(base, 'agent'))
    const delegate = 'mcp__collaboration__delegate_agent'
    const appPath = join(root, 'src', 'app.ts')
    const secondPath = join(root, 'src', 'second.ts')
    const thirdPath = join(root, 'src', 'third.ts')
    const docPath = join(root, 'notes.md')
    const memoryPath = join(root, 'memory', 'state.json')

    type Step = { name: string; args: Record<string, string> }
    const plans: Step[][] = [
      // Round 1: exempt docs pass, first code write blocked, confirm_self_execution unlocks write + edit
      [
        { name: 'write', args: { path: docPath, content: '# notes' } },
        { name: 'write', args: { path: memoryPath, content: '{"ok":true}' } },
        { name: 'write', args: { path: appPath, content: 'export const x = 1\n' } },
        { name: 'confirm_self_execution', args: { reason: 'SECRET_REASON_MUST_NOT_LOG', scope: 'src/app.ts' } },
        { name: 'write', args: { path: appPath, content: 'export const x = 1\n' } },
        { name: 'edit', args: { path: appPath, oldText: 'const x = 1', newText: 'const x = 2' } },
      ],
      // Round 2: fresh turn resets state -> blocked again, then delegate_agent unlocks subsequent code write
      [
        { name: 'write', args: { path: secondPath, content: 'export const y = 1\n' } },
        { name: delegate, args: {} },
        { name: 'write', args: { path: secondPath, content: 'export const y = 2\n' } },
      ],
      // Round 3: preWriteGate=false bypasses gate completely
      [
        { name: 'write', args: { path: thirdPath, content: 'export const z = 3\n' } },
      ],
    ]

    const requests: any[][] = []
    const logs: unknown[][] = []
    let sessionFile: string | undefined
    const runtimeSpy = spyOn(ModelRuntime, 'create').mockImplementation(async () => {
      const round = requests.length
      const captured: any[] = []
      requests.push(captured)
      let model: Model<any>
      let count = 0
      return {
        registerProvider(provider: string, config: any) { model = { ...config.models[0], provider } },
        getModel: () => model,
        getAvailableSnapshot: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple(_model: unknown, context: unknown) {
          captured.push(structuredClone(context))
          const step = plans[round]![count++]
          const stream = createAssistantMessageEventStream()
          const message: AssistantMessage = {
            role: 'assistant', api: model.api, provider: model.provider, model: model.id,
            content: step
              ? [{ type: 'toolCall', id: `gate-${round}-${count}`, name: step.name, arguments: step.args }]
              : [{ type: 'text', text: 'round done' }],
            stopReason: step ? 'toolUse' : 'stop', timestamp: Date.now(),
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          }
          stream.push({ type: 'done', reason: message.stopReason as 'toolUse' | 'stop', message })
          stream.end(message)
          return stream
        },
      } as unknown as ModelRuntime
    })

    const adapter = new PiAgentAdapter()
    try {
      let resumeSessionId: string | undefined
      const baseOptions: PiAgentQueryOptions = {
        sessionId: 'synthetic-owner', prompt: 'Implement feature', model: 'synthetic-model', cwd: root,
        apiKey: 'synthetic-test-not-a-credential', provider: 'anthropic', baseUrl: 'https://synthetic.invalid',
        systemPrompt: 'STABLE SYNTHETIC SYSTEM', permissionMode: 'bypassPermissions',
        piAgentDir: join(base, 'agent'), piSessionDir: join(base, 'sessions'), thinkingLevel: 'off', maxTurns: 30,
        delegationCheckpoint: { enabled: true, toolCalls: 10, preWriteGate: true },
        customTools: [
          defineTool({
            name: delegate, label: 'Synthetic delegation', description: 'Test only', parameters: Type.Object({}),
            async execute() { return { content: [{ type: 'text', text: 'delegated ok' }], details: {} } },
          }),
        ],
        onSessionId(id, file) { resumeSessionId = id; sessionFile = file },
        onDiagnosticEvent(event, fields) { if (event.startsWith('delegation-')) logs.push([event, fields]) },
      }

      // Round 1
      for await (const _message of adapter.query(baseOptions)) { /* drain */ }
      expect(readFileSync(docPath, 'utf8')).toBe('# notes')
      expect(readFileSync(memoryPath, 'utf8')).toBe('{"ok":true}')
      expect(readFileSync(appPath, 'utf8')).toBe('export const x = 2\n')
      expect(existsSync(secondPath)).toBe(false)

      const round1Bytes = readFileSync(sessionFile!)
      const round1Messages = SessionManager.open(sessionFile!).getBranch().filter(e => e.type === 'message')
      const blockedRound1 = round1Messages.filter(e => JSON.stringify(e.message).includes('【Proma 委派门禁】'))
      expect(blockedRound1).toHaveLength(1)
      expect(blockedRound1[0]!.message).toMatchObject({ role: 'toolResult', toolName: 'write', isError: true })

      // Round 2 (same session, new turn)
      for await (const _message of adapter.query({ ...baseOptions, resumeSessionId })) { /* drain */ }
      expect(readFileSync(secondPath, 'utf8')).toBe('export const y = 2\n')
      const round2Bytes = readFileSync(sessionFile!)
      // Zero JSONL rewrite: Round 1 bytes remain an exact immutable prefix
      expect(round2Bytes.subarray(0, round1Bytes.length).equals(round1Bytes)).toBe(true)

      // Zero prompt cache drift across Round 1 and Round 2: identical system messages (including tool declarations)
      const round1System = requests[0]![0]!.messages.filter((m: any) => m.role === 'system')
      expect(JSON.stringify(round1System)).toContain('confirm_self_execution')
      for (const req of [...requests[0]!, ...requests[1]!]) {
        expect(req.messages.filter((m: any) => m.role === 'system')).toEqual(round1System)
      }

      // Round 3: preWriteGate=false bypasses gate and omits confirm_self_execution tool
      for await (const _message of adapter.query({
        ...baseOptions,
        resumeSessionId,
        delegationCheckpoint: { enabled: true, toolCalls: 10, preWriteGate: false },
      })) { /* drain */ }
      expect(readFileSync(thirdPath, 'utf8')).toBe('export const z = 3\n')
      const round3System = requests[2]![0]!.messages.filter((m: any) => m.role === 'system')
      expect(round3System.some((m: any) => m.toolsRemoved?.some((t: any) => t.name === 'confirm_self_execution'))).toBe(true)

      // Diagnostic log assertions + strict redaction check (no path, no reason)
      expect(logs).toEqual([
        ['delegation-gate-blocked', { session: 'syntheti', tool: 'write' }],
        ['delegation-gate-self', { session: 'syntheti' }],
        ['delegation-gate-blocked', { session: 'syntheti', tool: 'write' }],
        ['delegation-gate-delegated', { session: 'syntheti' }],
      ])
      const serializedLogs = JSON.stringify(logs)
      expect(serializedLogs).not.toContain('SECRET_REASON_MUST_NOT_LOG')
      expect(serializedLogs).not.toContain('app.ts')
      expect(serializedLogs).not.toContain('second.ts')
    } finally {
      adapter.dispose(); runtimeSpy.mockRestore(); rmSync(base, { recursive: true, force: true })
    }
  })
}
