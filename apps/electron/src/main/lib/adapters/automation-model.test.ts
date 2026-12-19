import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertAutomationModelChangeAllowed,
  describeAutomationModel,
  isAutomationSessionModelAligned,
  listAvailableAutomationModels,
  normalizeBatchAutomationIds,
  resolveAutomationModelSelection,
  toAutomationChannels,
  type AutomationChannel,
} from './automation-model'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sampleChannels: AutomationChannel[] = [
  {
    id: 'ch-proxy',
    name: 'Proxy Gateway',
    provider: 'anthropic',
    enabled: true,
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true },
      { id: 'claude-fable-5-dd-anul-6-tpg', name: 'GPT 6.0 Luna', enabled: true },
      { id: 'claude-disabled', name: 'Claude Disabled', enabled: false },
    ],
  },
  {
    id: 'ch-codex',
    name: 'Codex Subscription',
    provider: 'openai-codex',
    enabled: true,
    models: [
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', enabled: true },
    ],
  },
  {
    id: 'ch-off',
    name: 'Disabled Channel',
    provider: 'openai',
    enabled: false,
    models: [
      { id: 'gpt-off', name: 'GPT Off', enabled: true },
    ],
  },
  {
    id: 'ch-empty',
    name: 'Empty Enabled Channel',
    provider: 'google',
    enabled: true,
    models: [
      { id: 'gem-off', name: 'Gem Off', enabled: false },
    ],
  },
]

describe('automation-model pure logic', () => {
  test('toAutomationChannels strips secrets and keeps only safe metadata', () => {
    const normalized = toAutomationChannels([
      {
        id: 'ch-1',
        name: 'Safe',
        provider: 'anthropic',
        enabled: true,
        models: [{ id: 'm-1', name: 'Model 1', enabled: true }],
      },
    ])
    expect(normalized).toEqual([
      {
        id: 'ch-1',
        name: 'Safe',
        provider: 'anthropic',
        enabled: true,
        models: [{ id: 'm-1', name: 'Model 1', enabled: true }],
      },
    ])
  })

  test('listAvailableAutomationModels filters disabled channels/models and marks current channel', () => {
    const result = listAvailableAutomationModels(sampleChannels, 'ch-codex', 'gpt-6-luna')
    expect(result.currentChannelId).toBe('ch-codex')
    expect(result.currentModelId).toBe('gpt-6-luna')
    expect(result.channels).toEqual([
      {
        channelId: 'ch-proxy',
        channelName: 'Proxy Gateway',
        provider: 'anthropic',
        isCurrent: false,
        models: [
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { id: 'claude-fable-5-dd-anul-6-tpg', name: 'GPT 6.0 Luna' },
        ],
      },
      {
        channelId: 'ch-codex',
        channelName: 'Codex Subscription',
        provider: 'openai-codex',
        isCurrent: true,
        models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna' }],
      },
    ])
  })

  test('describeAutomationModel exposes modelName for proxy aliases and degrades cleanly for missing/disabled channels', () => {
    const map = new Map(sampleChannels.map((c) => [c.id, c]))

    expect(
      describeAutomationModel({ channelId: 'ch-proxy', modelId: 'claude-fable-5-dd-anul-6-tpg' }, map),
    ).toEqual({
      channelId: 'ch-proxy',
      channelName: 'Proxy Gateway',
      channelProvider: 'anthropic',
      channelAvailable: true,
      modelId: 'claude-fable-5-dd-anul-6-tpg',
      modelName: 'GPT 6.0 Luna',
      modelAvailable: true,
    })

    expect(
      describeAutomationModel({ channelId: 'ch-proxy', modelId: 'claude-disabled' }, map),
    ).toEqual({
      channelId: 'ch-proxy',
      channelName: 'Proxy Gateway',
      channelProvider: 'anthropic',
      channelAvailable: true,
      modelId: 'claude-disabled',
      modelName: 'Claude Disabled',
      modelAvailable: false,
    })

    expect(
      describeAutomationModel({ channelId: 'ch-missing', modelId: 'old-model' }, map),
    ).toEqual({
      channelId: 'ch-missing',
      channelAvailable: false,
      modelId: 'old-model',
      modelAvailable: false,
    })

    expect(
      describeAutomationModel({ channelId: 'ch-off', modelId: 'gpt-off' }, map),
    ).toEqual({
      channelId: 'ch-off',
      channelName: 'Disabled Channel',
      channelProvider: 'openai',
      channelAvailable: false,
      modelId: 'gpt-off',
      modelName: 'GPT Off',
      modelAvailable: false,
    })
  })

  test('resolveAutomationModelSelection validates channel/model combinations strictly', () => {
    expect(
      resolveAutomationModelSelection({
        channels: sampleChannels,
        fallbackChannelId: 'ch-proxy',
        fallbackModelId: 'claude-opus-5-5',
      }),
    ).toEqual({
      changed: false,
      channelId: 'ch-proxy',
      modelId: 'claude-opus-5-5',
    })

    expect(
      resolveAutomationModelSelection({
        channels: sampleChannels,
        fallbackChannelId: 'ch-proxy',
        fallbackModelId: 'claude-opus-5-5',
        requestedModelId: 'claude-fable-5-dd-anul-6-tpg',
      }),
    ).toEqual({
      changed: true,
      channelId: 'ch-proxy',
      channelName: 'Proxy Gateway',
      channelProvider: 'anthropic',
      modelId: 'claude-fable-5-dd-anul-6-tpg',
      modelName: 'GPT 6.0 Luna',
    })

    expect(
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: 'ch-codex',
        requestedModelId: 'gpt-6-luna',
        requireExplicitPair: true,
      }),
    ).toEqual({
      changed: true,
      channelId: 'ch-codex',
      channelName: 'Codex Subscription',
      channelProvider: 'openai-codex',
      modelId: 'gpt-6-luna',
      modelName: 'GPT-6 Luna',
    })

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: 'ch-codex',
      }),
    ).toThrow(/必须同时提供 modelId/)

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: 'ch-off',
        requestedModelId: 'gpt-off',
      }),
    ).toThrow(/目标渠道不存在或未启用/)

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: 'ch-proxy',
        requestedModelId: 'claude-disabled',
      }),
    ).toThrow(/模型不属于目标渠道或未启用/)

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: 'ch-codex',
        requestedModelId: 'claude-opus-5-5',
      }),
    ).toThrow(/模型不属于目标渠道或未启用/)

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedChannelId: '   ',
        requestedModelId: 'gpt-6-luna',
      }),
    ).toThrow(/channelId 必须是非空/)

    expect(() =>
      resolveAutomationModelSelection({
        channels: sampleChannels,
        requestedModelId: 'gpt-6-luna',
        requireExplicitPair: true,
      }),
    ).toThrow(/必须同时提供有效的 channelId 和 modelId/)
  })

  test('assertAutomationModelChangeAllowed blocks unattended automation, delegation, and automation-owned delegation wake runs', () => {
    expect(() => assertAutomationModelChangeAllowed({ triggeredBy: 'user' })).not.toThrow()
    expect(() => assertAutomationModelChangeAllowed({ triggeredBy: 'external' })).not.toThrow()
    expect(() => assertAutomationModelChangeAllowed({})).not.toThrow()
    // Direct user follow-up inside an automation session is still explicit user intent.
    expect(() =>
      assertAutomationModelChangeAllowed({ triggeredBy: 'user', sourceAutomationId: 'auto-1' }),
    ).not.toThrow()
    // Delegation wake marks triggeredBy='external' on an automation-owned parent session: must block.
    expect(() =>
      assertAutomationModelChangeAllowed({ triggeredBy: 'external', sourceAutomationId: 'auto-1' }),
    ).toThrow(/禁止修改定时任务的执行渠道或模型/)
    expect(() =>
      assertAutomationModelChangeAllowed({ triggeredBy: undefined, sourceAutomationId: 'auto-1' }),
    ).toThrow(/禁止修改定时任务的执行渠道或模型/)
    expect(() =>
      assertAutomationModelChangeAllowed({ triggeredBy: 'user', sourceDelegationId: 'del-1' }),
    ).toThrow(/禁止修改定时任务的执行渠道或模型/)
    expect(() => assertAutomationModelChangeAllowed({ triggeredBy: 'automation' })).toThrow(
      /禁止修改定时任务的执行渠道或模型/,
    )
    expect(() => assertAutomationModelChangeAllowed({ triggeredBy: 'delegation' })).toThrow(
      /禁止修改定时任务的执行渠道或模型/,
    )
  })

  test('normalizeBatchAutomationIds trims, deduplicates, and rejects empty inputs', () => {
    expect(normalizeBatchAutomationIds([' a ', 'b', 'a'])).toEqual(['a', 'b'])
    expect(() => normalizeBatchAutomationIds([])).toThrow(/非空定时任务 ID 数组/)
    expect(() => normalizeBatchAutomationIds(['ok', '  '])).toThrow(/每一项都必须是非空/)
  })

  test('isAutomationSessionModelAligned detects channelId or modelId drift', () => {
    expect(
      isAutomationSessionModelAligned(
        { channelId: 'ch-codex', modelId: 'gpt-6-luna' },
        { channelId: 'ch-codex', modelId: 'gpt-6-luna' },
      ),
    ).toBe(true)
    expect(
      isAutomationSessionModelAligned(
        { channelId: 'ch-proxy', modelId: 'claude-opus-5-5' },
        { channelId: 'ch-codex', modelId: 'gpt-6-luna' },
      ),
    ).toBe(false)
    expect(
      isAutomationSessionModelAligned(
        { channelId: 'ch-proxy', modelId: 'claude-opus-5-5' },
        { channelId: 'ch-proxy', modelId: 'claude-fable-5-dd-anul-6-tpg' },
      ),
    ).toBe(false)
  })
})

describe('automation-manager model switching and batch persistence', () => {
  test('updateAutomation and batchUpdateAutomationModels clear lastSessionId and preserve schedule fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'automation-model-manager-test-'))
    tempDirs.push(dir)
    const indexPath = join(dir, 'automations.json')
    writeFileSync(indexPath, JSON.stringify({
      version: 4,
      automations: [
        {
          id: 'task-claude-active',
          name: 'Claude Active Task',
          prompt: 'Run check',
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
          workspaceId: 'ws-1',
          active: true,
          scheduleType: 'daily',
          timeOfDay: '09:00',
          intervalMinutes: 60,
          sessionMode: 'reuse',
          permissionMode: 'bypassPermissions',
          createdAt: 1000,
          updatedAt: 1000,
          nextRunAt: 9999999999000,
          runCount: 3,
          runHistory: [],
          lastSessionId: 'sess-old-1',
        },
        {
          id: 'task-claude-paused',
          name: 'Claude Paused Task',
          prompt: 'Paused check',
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
          workspaceId: 'ws-1',
          active: false,
          scheduleType: 'weekly',
          dayOfWeek: 1,
          timeOfDay: '10:00',
          intervalMinutes: 60,
          sessionMode: 'daily',
          permissionMode: 'bypassPermissions',
          createdAt: 1000,
          updatedAt: 1000,
          nextRunAt: 8888888888000,
          runCount: 2,
          runHistory: [],
          lastSessionId: 'sess-old-2',
        },
        {
          id: 'task-already-gpt',
          name: 'Already GPT Task',
          prompt: 'GPT check',
          channelId: 'ch-codex',
          modelId: 'gpt-6-luna',
          workspaceId: 'ws-1',
          active: true,
          scheduleType: 'daily',
          timeOfDay: '11:00',
          intervalMinutes: 60,
          sessionMode: 'reuse',
          permissionMode: 'bypassPermissions',
          createdAt: 1000,
          updatedAt: 1000,
          nextRunAt: 7777777777000,
          runCount: 1,
          runHistory: [],
          lastSessionId: 'sess-keep-gpt',
        },
      ],
    }))

    const configPathsUrl = new URL('../config-paths.ts', import.meta.url).pathname
    const managerUrl = new URL('../automation-manager.ts', import.meta.url).href

    const output = execFileSync(process.execPath, ['--eval', `
      import { mock } from 'bun:test';
      const indexPath = process.env.AUTOMATION_TEST_INDEX;
      mock.module(${JSON.stringify(configPathsUrl)}, () => ({
        getAutomationsPath: () => indexPath,
      }));
      const { updateAutomation, batchUpdateAutomationModels } = await import(${JSON.stringify(managerUrl)});
      const single = updateAutomation({ id: 'task-claude-active', channelId: 'ch-codex', modelId: 'gpt-6-luna' });
      const batch = batchUpdateAutomationModels(
        ['task-claude-paused', 'task-already-gpt', 'task-missing', 'task-claude-paused'],
        'ch-codex',
        'gpt-6-luna',
      );
      console.log('TEST_RESULT=' + JSON.stringify({ single, batch }));
    `], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, AUTOMATION_TEST_INDEX: indexPath },
    })

    const line = output.split('\n').find((item) => item.startsWith('TEST_RESULT='))
    if (!line) throw new Error(`Missing test result: ${output}`)
    const parsed = JSON.parse(line.slice('TEST_RESULT='.length))

    expect(parsed.single.channelId).toBe('ch-codex')
    expect(parsed.single.modelId).toBe('gpt-6-luna')
    expect(parsed.single.lastSessionId).toBeUndefined()
    expect(parsed.single.nextRunAt).toBe(9999999999000)

    expect(parsed.batch.updated).toHaveLength(1)
    expect(parsed.batch.updated[0]).toMatchObject({
      id: 'task-claude-paused',
      active: false,
      previousChannelId: 'ch-proxy',
      previousModelId: 'claude-opus-5-5',
      nextRunAt: 8888888888000,
    })
    expect(parsed.batch.skippedUnchanged).toEqual([
      { id: 'task-already-gpt', name: 'Already GPT Task', active: true },
    ])
    expect(parsed.batch.notFound).toEqual(['task-missing'])

    const persisted = JSON.parse(readFileSync(indexPath, 'utf8')).automations as Array<Record<string, unknown>>
    const activeTask = persisted.find((a) => a.id === 'task-claude-active')!
    const pausedTask = persisted.find((a) => a.id === 'task-claude-paused')!
    const gptTask = persisted.find((a) => a.id === 'task-already-gpt')!

    expect(activeTask.lastSessionId).toBeUndefined()
    expect(pausedTask.channelId).toBe('ch-codex')
    expect(pausedTask.modelId).toBe('gpt-6-luna')
    expect(pausedTask.active).toBe(false)
    expect(pausedTask.lastSessionId).toBeUndefined()
    expect(pausedTask.nextRunAt).toBe(8888888888000)
    // Unchanged task keeps its existing reusable session.
    expect(gptTask.lastSessionId).toBe('sess-keep-gpt')
  })
})

describe('pi-builtin-tools automation model MCP tools', () => {
  test('list_models, list_automations, create_automation, update_automation, and batch_update_models work end-to-end with security guard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'automation-mcp-tools-test-'))
    tempDirs.push(dir)
    const indexPath = join(dir, 'automations.json')
    writeFileSync(indexPath, JSON.stringify({
      version: 4,
      automations: [
        {
          id: 'task-1',
          name: 'Real Claude Task',
          prompt: 'Check status',
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
          workspaceId: 'ws-1',
          active: true,
          scheduleType: 'daily',
          timeOfDay: '09:00',
          intervalMinutes: 60,
          sessionMode: 'reuse',
          permissionMode: 'bypassPermissions',
          createdAt: 1000,
          updatedAt: 1000,
          nextRunAt: 9999999999000,
          runCount: 1,
          runHistory: [],
          lastSessionId: 'sess-1',
        },
        {
          id: 'task-2',
          name: 'Proxy GPT Alias Task',
          prompt: 'Alias check',
          channelId: 'ch-proxy',
          modelId: 'claude-fable-5-dd-anul-6-tpg',
          workspaceId: 'ws-1',
          active: true,
          scheduleType: 'daily',
          timeOfDay: '10:00',
          intervalMinutes: 60,
          sessionMode: 'daily',
          permissionMode: 'bypassPermissions',
          createdAt: 1000,
          updatedAt: 1000,
          nextRunAt: 9999999999000,
          runCount: 0,
          runHistory: [],
        },
      ],
    }))

    const configPathsUrl = new URL('../config-paths.ts', import.meta.url).pathname
    const channelManagerUrl = new URL('../channel-manager.ts', import.meta.url).pathname
    const workspaceManagerUrl = new URL('../agent-workspace-manager.ts', import.meta.url).pathname
    const sessionManagerUrl = new URL('../agent-session-manager.ts', import.meta.url).pathname
    const schedulerUrl = new URL('../automation-scheduler.ts', import.meta.url).pathname
    const builtinToolsUrl = new URL('./pi-builtin-tools.ts', import.meta.url).href

    const output = execFileSync(process.execPath, ['--eval', `
      import { mock } from 'bun:test';
      const indexPath = process.env.AUTOMATION_TEST_INDEX;
      let broadcasts = 0;

      mock.module('electron', () => ({
        app: {
          getPath: () => process.env.HOME,
          getAppPath: () => process.cwd(),
          isPackaged: false,
          getName: () => 'Proma',
          getVersion: () => '0.19.58',
        },
        shell: { openExternal: async () => {}, openPath: async () => '' },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
        Notification: class Notification { show() {} },
        safeStorage: { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
        BrowserWindow: { getAllWindows: () => [] },
        ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
        MessageChannelMain: class MessageChannelMain {},
        utilityProcess: { fork: () => ({}) },
        session: { defaultSession: {} },
        net: { fetch: globalThis.fetch },
        screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
        clipboard: { readText: () => '', writeText: () => {} },
        powerMonitor: { on: () => {} },
      }));

      const actualConfigPaths = await import(${JSON.stringify(new URL('../config-paths.ts', import.meta.url).href)});
      const actualChannelManager = await import(${JSON.stringify(new URL('../channel-manager.ts', import.meta.url).href)});
      const actualWorkspaceManager = await import(${JSON.stringify(new URL('../agent-workspace-manager.ts', import.meta.url).href)});
      const actualSessionManager = await import(${JSON.stringify(new URL('../agent-session-manager.ts', import.meta.url).href)});
      const actualScheduler = await import(${JSON.stringify(new URL('../automation-scheduler.ts', import.meta.url).href)});

      mock.module(${JSON.stringify(configPathsUrl)}, () => ({
        ...actualConfigPaths,
        getAutomationsPath: () => indexPath,
      }));
      mock.module(${JSON.stringify(channelManagerUrl)}, () => ({
        ...actualChannelManager,
        listChannels: () => ([
          {
            id: 'ch-proxy',
            name: 'Proxy Gateway',
            provider: 'anthropic',
            baseUrl: 'https://proxy.example.com',
            apiKey: 'ENCRYPTED_SECRET_MUST_NOT_LEAK',
            enabled: true,
            models: [
              { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true },
              { id: 'claude-fable-5-dd-anul-6-tpg', name: 'GPT 6.0 Luna', enabled: true },
            ],
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'ch-codex',
            name: 'Codex Subscription',
            provider: 'openai-codex',
            baseUrl: 'https://codex.example.com',
            apiKey: 'ENCRYPTED_CODEX_SECRET',
            enabled: true,
            models: [
              { id: 'gpt-6-luna', name: 'GPT-6 Luna', enabled: true },
            ],
            createdAt: 1,
            updatedAt: 1,
          },
        ]),
      }));
      mock.module(${JSON.stringify(workspaceManagerUrl)}, () => ({
        ...actualWorkspaceManager,
        getWorktreeRepos: () => [],
        getAgentWorkspace: (id) => id === 'ws-1' ? { id: 'ws-1', name: 'Main WS', slug: 'main' } : undefined,
        listAgentWorkspaces: () => [{ id: 'ws-1', name: 'Main WS', slug: 'main' }],
        listAgentWorkspacesWithProjectRootStatus: async () => [],
      }));
      mock.module(${JSON.stringify(sessionManagerUrl)}, () => ({
        ...actualSessionManager,
        getAgentSessionMeta: (sessionId) => {
          if (sessionId === 'sess-auto-wake') return { id: sessionId, sourceAutomationId: 'task-1' };
          return { id: sessionId };
        },
      }));
      mock.module(${JSON.stringify(schedulerUrl)}, () => ({
        ...actualScheduler,
        broadcastChanged: () => { broadcasts += 1 },
        runAutomationNow: async () => {},
      }));

      const { buildPiBuiltinTools } = await import(${JSON.stringify(builtinToolsUrl)});
      const fakeSdk = { defineTool: (def) => def };
      const parseToolText = (res) => JSON.parse(res.content[0].text);

      const userTools = (await buildPiBuiltinTools(fakeSdk, {
        sessionId: 'sess-main',
        channelId: 'ch-codex',
        modelId: 'gpt-6-luna',
        workspaceId: 'ws-1',
        workspaceSlug: 'main',
        agentCwd: process.cwd(),
        allowedRoots: [process.cwd()],
        permissionMode: 'default',
        triggeredBy: 'user',
        productivityTools: { automation: true, planning: false, collaboration: false },
      })).tools;

      const byName = (tools, name) => tools.find((t) => t.name === name);

      const listModelsRes = await byName(userTools, 'mcp__automation__list_models').execute('c1', {});
      const listModelsRaw = listModelsRes.content[0].text;
      const listAutomationsRes = parseToolText(
        await byName(userTools, 'mcp__automation__list_automations').execute('c2', {}),
      );

      const batchRes = parseToolText(
        await byName(userTools, 'mcp__automation__batch_update_models').execute('c3', {
          ids: ['task-1'],
          channelId: 'ch-codex',
          modelId: 'gpt-6-luna',
        }),
      );

      const createdRes = parseToolText(
        await byName(userTools, 'mcp__automation__create_automation').execute('c4', {
          name: 'Explicit Model Task',
          prompt: 'Do periodic check',
          scheduleType: 'daily',
          timeOfDay: '12:00',
          channelId: 'ch-proxy',
          modelId: 'claude-fable-5-dd-anul-6-tpg',
        }),
      );

      const autoTools = (await buildPiBuiltinTools(fakeSdk, {
        sessionId: 'sess-auto',
        channelId: 'ch-codex',
        modelId: 'gpt-6-luna',
        workspaceId: 'ws-1',
        workspaceSlug: 'main',
        agentCwd: process.cwd(),
        allowedRoots: [process.cwd()],
        permissionMode: 'bypassPermissions',
        triggeredBy: 'automation',
        productivityTools: { automation: true, planning: false, collaboration: false },
      })).tools;

      let autoUpdateError = null;
      try {
        await byName(autoTools, 'mcp__automation__update_automation').execute('c5', {
          id: 'task-1',
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
        });
      } catch (err) {
        autoUpdateError = err instanceof Error ? err.message : String(err);
      }

      let autoBatchError = null;
      try {
        await byName(autoTools, 'mcp__automation__batch_update_models').execute('c6', {
          ids: ['task-1'],
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
        });
      } catch (err) {
        autoBatchError = err instanceof Error ? err.message : String(err);
      }

      // Simulate personal-delegation-wake waking an automation-owned parent session with triggeredBy='external'.
      const autoWakeTools = (await buildPiBuiltinTools(fakeSdk, {
        sessionId: 'sess-auto-wake',
        channelId: 'ch-codex',
        modelId: 'gpt-6-luna',
        workspaceId: 'ws-1',
        workspaceSlug: 'main',
        agentCwd: process.cwd(),
        allowedRoots: [process.cwd()],
        permissionMode: 'bypassPermissions',
        triggeredBy: 'external',
        productivityTools: { automation: true, planning: false, collaboration: false },
      })).tools;

      let autoWakeUpdateError = null;
      try {
        await byName(autoWakeTools, 'mcp__automation__update_automation').execute('c7', {
          id: 'task-1',
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
        });
      } catch (err) {
        autoWakeUpdateError = err instanceof Error ? err.message : String(err);
      }

      let autoWakeBatchError = null;
      try {
        await byName(autoWakeTools, 'mcp__automation__batch_update_models').execute('c8', {
          ids: ['task-1'],
          channelId: 'ch-proxy',
          modelId: 'claude-opus-5-5',
        });
      } catch (err) {
        autoWakeBatchError = err instanceof Error ? err.message : String(err);
      }

      console.log('MCP_RESULT=' + JSON.stringify({
        listModelsRaw,
        listModels: JSON.parse(listModelsRaw),
        listAutomations: listAutomationsRes,
        batchRes,
        createdRes,
        autoUpdateError,
        autoBatchError,
        autoWakeUpdateError,
        autoWakeBatchError,
        broadcasts,
      }));
    `], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, AUTOMATION_TEST_INDEX: indexPath },
    })

    const line = output.split('\n').find((item) => item.startsWith('MCP_RESULT='))
    if (!line) throw new Error(`Missing MCP test result: ${output}`)
    const parsed = JSON.parse(line.slice('MCP_RESULT='.length))

    // Secrets must never appear in list_models output.
    expect(parsed.listModelsRaw).not.toContain('ENCRYPTED_SECRET_MUST_NOT_LEAK')
    expect(parsed.listModelsRaw).not.toContain('ENCRYPTED_CODEX_SECRET')
    expect(parsed.listModelsRaw).not.toContain('baseUrl')
    expect(parsed.listModels.channels).toHaveLength(2)

    // list_automations enriches modelName so proxy aliases are unambiguous.
    const aliasItem = parsed.listAutomations.automations.find((a: Record<string, unknown>) => a.id === 'task-2')
    expect(aliasItem.modelId).toBe('claude-fable-5-dd-anul-6-tpg')
    expect(aliasItem.modelName).toBe('GPT 6.0 Luna')
    expect(aliasItem.channelName).toBe('Proxy Gateway')
    expect(aliasItem.modelAvailable).toBe(true)

    // batch_update_models updates task-1 atomically and reports previous/target model names.
    expect(parsed.batchRes.updatedCount).toBe(1)
    expect(parsed.batchRes.target).toMatchObject({
      channelId: 'ch-codex',
      channelName: 'Codex Subscription',
      modelId: 'gpt-6-luna',
      modelName: 'GPT-6 Luna',
    })
    expect(parsed.batchRes.updated[0]).toMatchObject({
      id: 'task-1',
      previousChannelId: 'ch-proxy',
      previousChannelName: 'Proxy Gateway',
      previousModelId: 'claude-opus-5-5',
      previousModelName: 'Claude Opus 5.5',
    })

    // create_automation honors explicit channelId/modelId.
    expect(parsed.createdRes.automation).toMatchObject({
      channelId: 'ch-proxy',
      modelId: 'claude-fable-5-dd-anul-6-tpg',
      modelName: 'GPT 6.0 Luna',
    })

    // Unattended automation runs and automation-owned delegation wake runs are blocked from changing models.
    expect(parsed.autoUpdateError).toContain('禁止修改定时任务的执行渠道或模型')
    expect(parsed.autoBatchError).toContain('禁止修改定时任务的执行渠道或模型')
    expect(parsed.autoWakeUpdateError).toContain('禁止修改定时任务的执行渠道或模型')
    expect(parsed.autoWakeBatchError).toContain('禁止修改定时任务的执行渠道或模型')
    expect(parsed.broadcasts).toBe(2)
  })
})
