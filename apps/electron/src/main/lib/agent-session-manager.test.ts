import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMetadataChange, SDKMessage } from '@proma/shared'

type AgentSessionManager = typeof import('./agent-session-manager')
type AgentSessionContextPrompt = typeof import('./agent-session-context-prompt')

let manager: AgentSessionManager
let contextPrompt: AgentSessionContextPrompt
let tempHome: string
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV

// agent-session-manager loads Pi lazily for fork/rewind, so this focused fake isolates
// entry-tree semantics without requiring a real Pi session JSONL fixture.
mock.module('@earendil-works/pi-coding-agent', () => ({
  SessionManager: {
    open: (sessionFile: string) => ({
      createBranchedSession: (entryId: string) => {
        const branchFile = join(tempHome, `.pi-branch-${entryId}.jsonl`)
        writeFileSync(branchFile, '', 'utf-8')
        return branchFile
      },
      getSessionFile: () => sessionFile,
      getSessionId: () => 'pi-test-session',
      getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
    }),
    forkFrom: (_branchFile: string) => {
      const forkFile = join(tempHome, '.pi-fork.jsonl')
      writeFileSync(forkFile, '', 'utf-8')
      return {
        getSessionFile: () => forkFile,
        getSessionId: () => 'pi-fork-session',
        getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
      }
    },
  },
}))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

function jsonl(rows: string[]): string {
  return rows.join('\n') + '\n'
}

function writeAgentSessionJsonl(sessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'agent-sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(rows), 'utf-8')
}

function writeAgentSessionsIndex(sessions: Array<{
  id: string
  title: string
  workspaceId: string
  createdAt: number
  updatedAt: number
  confinedOrigin?: boolean
  parentSessionId?: string
  agentRuntime?: string
  sdkSessionId?: string
  piSessionFile?: string
  piEntryBindings?: Record<string, string>
  forkSourceSdkSessionId?: string
  resumeAtMessageUuid?: string
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 1, sessions }), 'utf-8')
}

function writeAgentWorkspacesIndex(workspaces: Array<{
  id: string
  name: string
  slug: string
  externalAccess?: 'confined' | 'read-write'
  createdAt: number
  updatedAt: number
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-workspaces.json'), JSON.stringify({ version: 2, workspaces }), 'utf-8')
}

function createIndexedSessions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index}`,
    title: `会话 ${index}`,
    workspaceId: 'workspace-a',
    createdAt: index,
    updatedAt: index,
  }))
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-agent-session-manager-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
  manager = await import('./agent-session-manager')
  contextPrompt = await import('./agent-session-context-prompt')
})

afterAll(() => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('Agent 会话 JSONL 读取', () => {
  test('Given 会话 JSONL 混入损坏行 When 读取 SDKMessage Then 跳过坏行并保留其它消息', () => {
    writeAgentSessionJsonl('session-with-bad-line', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] }, parent_tool_use_id: null }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '仍然可读' }] }, parent_tool_use_id: null }),
    ])

    const messages = manager.getAgentSessionSDKMessages('session-with-bad-line')

    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 会话 JSONL 存在损坏行 When 截断 SDKMessage Then 抛错避免重写不完整历史', () => {
    writeAgentSessionJsonl('session-truncate-bad-line', [
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '完成' }] } }),
      '{ 这不是合法 JSON',
    ])

    expect(() => manager.truncateSDKMessages('session-truncate-bad-line', 'assistant-1'))
      .toThrow('JSONL 第 2 行解析失败')
  })
})

describe('Agent 会话 runtime 元数据', () => {
  test('Given 已保存 OpenAI medium 默认值 When 新建会话 Then 始终创建并持久化 Pi 会话', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'max',
      defaultOpenAIThinkingLevel: 'medium',
    }), 'utf-8')

    try {
      const session = manager.createAgentSession('默认内核会话')

      expect(session.reasoningLevel).toBe('medium')
      expect(manager.getAgentSessionMeta(session.id)?.reasoningLevel).toBe('medium')
    } finally {
      rmSync(settingsPath, { force: true })
    }
  })

  test('Given 历史 Claude 会话 When 读取并尝试分叉或回退 Then 迁移为只读 transcript 并拒绝续接', async () => {
    writeAgentSessionsIndex([{
      id: 'legacy-claude-session',
      title: '历史 Claude 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'claude',
      sdkSessionId: 'claude-artifact',
      piSessionFile: '/tmp/not-a-pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      forkSourceSdkSessionId: 'claude-source',
      resumeAtMessageUuid: 'assistant-1',
    }, {
      id: 'legacy-implicit-session',
      title: '缺少 runtime 的历史会话',
      workspaceId: 'workspace-a',
      createdAt: 2,
      updatedAt: 2,
    }])

    const migrated = manager.getAgentSessionMeta('legacy-claude-session')
    const implicitlyMigrated = manager.getAgentSessionMeta('legacy-implicit-session')

    expect(migrated).toMatchObject({
      legacyTranscript: { sourceRuntime: 'claude', continuationRequired: true },
    })
    expect(migrated?.sdkSessionId).toBeUndefined()
    expect(migrated?.piSessionFile).toBeUndefined()
    expect(migrated?.piEntryBindings).toBeUndefined()
    expect(implicitlyMigrated?.legacyTranscript).toEqual({ sourceRuntime: 'claude', continuationRequired: true })
    await expect(manager.forkAgentSession({ sessionId: 'legacy-claude-session', upToMessageUuid: 'assistant-1' }))
      .rejects.toThrow('历史 Claude transcript 为只读')
    await expect(manager.rewindPiAgentSession('legacy-claude-session', 'assistant-1'))
      .rejects.toThrow('历史 Claude transcript 为只读')
  })

  test('Given Pi session moved to another workspace When metadata is persisted Then clears the cwd-bound artifact and bindings', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '工作区 B', slug: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-session-to-move',
      title: 'Pi 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      sdkSessionId: 'pi-session-id',
      piSessionFile: '/tmp/pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
    }])
    mkdirSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'pi-session-to-move'), { recursive: true })

    const moved = manager.moveSessionToWorkspace('pi-session-to-move', 'workspace-b')

    expect(moved.workspaceId).toBe('workspace-b')
    expect(moved.sdkSessionId).toBeUndefined()
    expect(moved.piSessionFile).toBeUndefined()
    expect(moved.piEntryBindings).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'pi-session-to-move'))).toBe(true)
  })

  test('Given 新安装用户保存关闭思考 When 连续新建会话 Then 不被旧版迁移改回 high', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const indexBackupPath = `${indexPath}.bak`
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    rmSync(indexPath, { force: true })
    rmSync(indexBackupPath, { force: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'medium',
      defaultOpenAIThinkingLevel: 'off',
    }), 'utf-8')

    try {
      const firstSession = manager.createAgentSession('关闭思考会话一')
      const secondSession = manager.createAgentSession('关闭思考会话二')

      expect(manager.getAgentSessionMeta(firstSession.id)?.reasoningLevel).toBe('off')
      expect(manager.getAgentSessionMeta(secondSession.id)?.reasoningLevel).toBe('off')
    } finally {
      rmSync(settingsPath, { force: true })
      rmSync(indexPath, { force: true })
      rmSync(indexBackupPath, { force: true })
    }
  })

  test('Given session settings When updating Then persists reasoning depth per session', () => {
    const session = manager.createAgentSession('Codex 会话')

    const updated = manager.updateAgentSessionMeta(session.id, { reasoningLevel: 'xhigh' })

    expect(updated.reasoningLevel).toBe('xhigh')
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ reasoningLevel: 'xhigh' })
  })

  test('Given a session When star state is updated Then it persists without changing freshness or archive state', () => {
    const session = manager.createAgentSession('星标会话')
    const archived = manager.updateAgentSessionMeta(session.id, { archived: true })

    const updated = manager.updateAgentSessionMeta(session.id, { starred: true })

    expect(updated).toMatchObject({ starred: true, archived: true })
    expect(updated.updatedAt).toBe(archived.updatedAt)
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ starred: true, archived: true })
  })
})

describe('Agent 会话正文搜索', () => {
  test('Given 用户/助手正文和内部块 When 搜索 Then 只返回最多两个不同正文消息命中', async () => {
    writeAgentSessionsIndex([{
      id: 'search-content-session',
      title: '正文搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('search-content-session', [
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-internal',
        message: {
          content: [
            { type: 'thinking', thinking: '命中词隐藏思考' },
            { type: 'tool_use', name: 'Read', input: { query: '命中词工具参数' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'user-1',
        message: { content: [{ type: 'text', text: '用户正文命中词' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: { content: [{ type: 'text', text: '助手正文命中词' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tool-result-user',
        message: { content: [{ type: 'tool_result', content: '命中词工具结果' }] },
      }),
    ])

    const results = await manager.searchAgentSessionMessages('命中词')

    expect(results).toHaveLength(2)
    expect(results.map((result) => result.messageId)).toEqual(['user-1', 'assistant-1'])
    expect(results.every((result) => result.role === 'user' || result.role === 'assistant')).toBe(true)
  })

  test('Given 单会话中有多个不同质量的命中 When 搜索 Then 只保留两条最佳结果并让 user 同分优先', async () => {
    writeAgentSessionsIndex([{
      id: 'ranked-search-session',
      title: '排序搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('ranked-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'fuzzy', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'fragment', message: { content: [{ type: 'text', text: '搜索优化内容' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'assistant-exact'])
    expect(results.map((result) => result.role)).toEqual(['user', 'assistant'])
  })

  test('Given 重复的 Agent SDK snapshot When 搜索 Then 每个 messageId 只返回最佳命中一次', async () => {
    writeAgentSessionsIndex([{
      id: 'deduplicated-search-session',
      title: '去重搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('deduplicated-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'duplicate'])
    expect(results).toHaveLength(2)
  })

  test('Given 超过 100 个命中会话 When 搜索 Then 最多返回 100 个会话且每个最多两个命中', async () => {
    const sessions = createIndexedSessions(101)
    writeAgentSessionsIndex(sessions)
    for (const session of sessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', uuid: `${session.id}-1`, message: { content: [{ type: 'text', text: '命中词一' }] } }),
        JSON.stringify({ type: 'assistant', uuid: `${session.id}-2`, message: { content: [{ type: 'text', text: '命中词二' }] } }),
        JSON.stringify({ type: 'user', uuid: `${session.id}-3`, message: { content: [{ type: 'text', text: '命中词三' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionMessages('命中词')
    const sessionIds = new Set(results.map((result) => result.sessionId))

    expect(sessionIds).toHaveLength(100)
    expect(results).toHaveLength(200)
    expect([...sessionIds][0]).toBe('session-100')
    expect(results.filter((result) => result.sessionId === 'session-100')).toHaveLength(2)
  })
})

describe('Agent 会话引用搜索', () => {
  test('Given 工作区有超过 20 个会话 When 请求最近 200 条 Then 按更新时间返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 200,
    })

    expect(results).toHaveLength(200)
    expect(results[0]?.sessionId).toBe('session-219')
    expect(results.at(-1)?.sessionId).toBe('session-20')
    expect(results.every((result) => result.matchSource === 'recent')).toBe(true)
  })

  test('Given 请求数量超过性能上限 When 搜索可引用会话 Then 最多返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 500,
    })

    expect(results).toHaveLength(200)
  })

  test('Given 未指定工作区 When 搜索可引用会话 Then 返回全部工作区的最近会话并标示来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '产品研发', slug: 'product-dev', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 2, updatedAt: 2 },
      { id: 'workspace-c', name: '当前项目', slug: 'current-project', createdAt: 3, updatedAt: 3 },
    ])
    writeAgentSessionsIndex([
      { id: 'workspace-a-session', title: '同名会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b-session', title: '同名会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
      { id: 'current-session', title: '当前会话', workspaceId: 'workspace-c', createdAt: 3, updatedAt: 3 },
    ])

    const results = await manager.searchAgentSessionReferences({
      excludeSessionId: 'current-session',
      limit: 200,
    })

    expect(results).toMatchObject([
      { sessionId: 'workspace-b-session', workspaceName: '客户支持', workspaceSlug: 'customer-support' },
      { sessionId: 'workspace-a-session', workspaceName: '产品研发', workspaceSlug: 'product-dev' },
    ])
  })

  test('Given 消息内容命中 When 搜索可引用会话 Then 异步返回匹配片段和工作区来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([
      { id: 'message-session', title: '项目讨论', workspaceId: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('message-session', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '需要核对跨工作区的会话引用。' }] } }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '跨工作区' })

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      sessionId: 'message-session',
      workspaceName: '客户支持',
      workspaceSlug: 'customer-support',
      matchSource: 'message',
      snippet: expect.stringContaining('跨工作区'),
    })
  })

  test('Given 正文扫描预算耗尽 When 较旧会话标题命中 Then 仍返回标题命中结果', async () => {
    const scannedSessions = Array.from({ length: 50 }, (_, index) => ({
      id: `body-scan-${index}`,
      title: `普通会话 ${index}`,
      workspaceId: 'workspace-a',
      createdAt: 100 - index,
      updatedAt: 100 - index,
    }))
    writeAgentSessionsIndex([
      ...scannedSessions,
      { id: 'older-title-match', title: '目标会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    for (const session of scannedSessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '没有匹配内容' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionReferences({ query: '目标' })

    expect(results).toMatchObject([{ sessionId: 'older-title-match', matchSource: 'title' }])
  })

  test('Given 正文命中在单文件扫描上限之后 When 搜索引用 Then 不读取超出输入补全预算的历史', async () => {
    writeAgentSessionsIndex([
      { id: 'oversized-session', title: '大历史', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('oversized-session', [
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: `${'x'.repeat(300 * 1024)}隐藏关键词` }] },
      }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '隐藏关键词' })

    expect(results).toEqual([])
  })
})

describe('Pi entry binding recovery', () => {
  test('Given Pi branch excludes later entries When fork Then keeps only bindings in the fork artifact', async () => {
    const piSessionFile = join(tempHome, '.pi-source-fork.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-fork-source', title: 'Pi source', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-missing': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-fork-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-fork-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionMeta(forked.id)?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(forked.piSessionFile && existsSync(forked.piSessionFile)).toBe(true)
  })

  test('Given rewind excludes transcript and artifact entries When rewinding Then keeps only valid retained assistant bindings', async () => {
    const piSessionFile = join(tempHome, '.pi-source-rewind.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-rewind-source', title: 'Pi rewind', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-alias': 'entry-keep',
        'assistant-broken': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-rewind-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-after', message: { content: [{ type: 'text', text: '后续' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const retainedCount = await manager.rewindPiAgentSession('pi-rewind-source', 'assistant-keep')

    expect(retainedCount).toBe(2)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionSDKMessages('pi-rewind-source').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['user-1', 'assistant-keep'])
  })
})

describe('Agent 会话引用 prompt', () => {
  test('Given 用户显式引用跨工作区会话 When 构建发送 prompt Then 保留该会话上下文', () => {
    writeAgentSessionsIndex([
      { id: 'current-session', title: '当前工作区会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'other-workspace-session', title: '其他工作区会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
    ])

    const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
    const originalResourcesPath = processWithResourcesPath.resourcesPath
    processWithResourcesPath.resourcesPath = tempHome
    try {
      const prompt = contextPrompt.buildReferencedSessionsPrompt(
        'current-session',
        ['other-workspace-session'],
      )

      expect(prompt).toContain('id="other-workspace-session"')
      expect(prompt).toContain('title="其他工作区会话"')
      expect(prompt).not.toContain('同工作区')
    } finally {
      Object.defineProperty(processWithResourcesPath, 'resourcesPath', {
        value: originalResourcesPath,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('会话元数据增量事件', () => {
  test('创建、更新、跨工作区移动和删除按单调序号发布最小脱敏元数据', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '工作区 B', slug: 'workspace-b', createdAt: 2, updatedAt: 2 },
    ])
    const events: AgentSessionMetadataChange[] = []
    const unsubscribe = manager.onAgentSessionMetadataChanged((change) => events.push(change))
    try {
      const created = manager.createAgentSession('增量测试', undefined, 'workspace-a', undefined, undefined, undefined, true)
      manager.updateAgentSessionMeta(created.id, {
        title: '已确认会话', isDraft: false, archived: true, starred: true,
        parentSessionId: 'parent-test', rootSessionId: 'root-test', sourceDelegationId: 'delegation-test',
        delegationStatus: 'running', sourceAutomationId: 'automation-test',
      })
      manager.updateAgentSessionMeta(created.id, { sourceAutomationId: undefined })
      manager.moveSessionToWorkspace(created.id, 'workspace-b')
      manager.deleteAgentSession(created.id)

      expect(events).toHaveLength(5)
      expect(events.every((event) => event.epoch === events[0]?.epoch && /^[0-9a-f-]{36}$/i.test(event.epoch))).toBe(true)
      expect(events.every((event, index) => index === 0 || event.sequence > events[index - 1]!.sequence)).toBe(true)
      expect(events.map((event) => event.action)).toEqual(['upsert', 'upsert', 'upsert', 'upsert', 'remove'])
      expect(events[0]?.session).toMatchObject({ id: created.id, title: '增量测试', isDraft: true, workspaceId: 'workspace-a' })
      expect(events[1]?.session).toMatchObject({
        title: '已确认会话', isDraft: false, archived: true, starred: true,
        parentSessionId: 'parent-test', rootSessionId: 'root-test', sourceDelegationId: 'delegation-test',
        delegationStatus: 'running', sourceAutomationId: 'automation-test',
      })
      expect(events[2]?.clearedFields).toContain('sourceAutomationId')
      expect(events[3]).toMatchObject({ workspaceId: 'workspace-b', previousWorkspaceId: 'workspace-a', session: { id: created.id } })
      expect(events[4]).toMatchObject({ action: 'remove', workspaceId: 'workspace-b', session: { id: created.id } })
      for (const event of events) {
        expect(event.session).not.toHaveProperty('piEntryBindings')
        expect(event.session).not.toHaveProperty('piSessionFile')
        expect(event.session).not.toHaveProperty('delegationGoal')
        expect(event.session).not.toHaveProperty('activeWorktree')
        expect(event.session).not.toHaveProperty('attachedDirectories')
        expect(event.session).not.toHaveProperty('delegationRole')
        expect(event.session).not.toHaveProperty('delegationDepth')
        expect(event.session).not.toHaveProperty('automationGraduated')
      }
    } finally {
      unsubscribe()
    }
  })
})

describe('Agent 会话删除墓碑', () => {
  test('Given 已删除会话的晚到 SDK 输出 When 追加 Then 不重新创建 transcript', () => {
    const id = 'deleted-session-late-output'
    writeAgentSessionsIndex([{ id, title: '待删除会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '原始消息' }] } })])

    manager.markAgentSessionDeleting(id)
    manager.deleteAgentSession(id)
    manager.appendSDKMessages(id, [{ type: 'result', subtype: 'success' } as never])

    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`))).toBe(false)
  })
})


describe('R2 confined origin provenance', () => {
  function setup() {
    writeAgentSessionsIndex([])
    writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }, { id: 'normal', name: 'Normal', slug: 'normal', createdAt: 1, updatedAt: 1 }])
  }
  test('only fresh sessions created under confined are marked, persisted, and not granted by moving', () => {
    setup()
    const fresh = manager.createAgentSession('Fresh', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: true })
    expect((fresh as { confinedOrigin?: boolean }).confinedOrigin).toBe(true)
    expect((manager.getAgentSessionMeta(fresh.id) as { confinedOrigin?: boolean }).confinedOrigin).toBe(true)
    const normal = manager.createAgentSession('Normal', undefined, 'normal')
    expect((normal as { confinedOrigin?: boolean }).confinedOrigin).toBeUndefined()
    const moved = manager.moveSessionToWorkspace(normal.id, 'customer')
    expect((moved as { confinedOrigin?: boolean }).confinedOrigin).not.toBe(true)
    manager.moveSessionToWorkspace(fresh.id, 'normal')
    expect((manager.moveSessionToWorkspace(fresh.id, 'customer') as { confinedOrigin?: boolean }).confinedOrigin).not.toBe(true)
  })
  test('importing Chat history revokes origin even for a fresh confined destination', () => {
    setup()
    const fresh = manager.createAgentSession('Import destination', undefined, 'customer')
    manager.updateAgentSessionMeta(fresh.id, { confinedOrigin: true } as Parameters<AgentSessionManager['updateAgentSessionMeta']>[1])
    manager.migrateChatToAgentSession('nonexistent-conversation', fresh.id)
    expect((manager.getAgentSessionMeta(fresh.id) as { confinedOrigin?: boolean }).confinedOrigin).not.toBe(true)
  })
  for (const origin of [undefined, true]) {
    test(`fork inherits only an existing origin marker (${origin})`, async () => {
      setup()
      const artifact = join(tempHome, 'origin-pi.jsonl'); writeFileSync(artifact, '')
      writeAgentSessionsIndex([{ id: 'source-origin', title: 'Source', workspaceId: 'customer', agentRuntime: 'pi', confinedOrigin: origin, piSessionFile: artifact, piEntryBindings: { 'assistant-origin': 'entry-keep' }, createdAt: 1, updatedAt: 1 }])
      const forked = await manager.forkAgentSession({ sessionId: 'source-origin', upToMessageUuid: 'assistant-origin' })
      expect((forked as { confinedOrigin?: boolean }).confinedOrigin).toBe(origin)
      expect((manager.getAgentSessionMeta(forked.id) as { confinedOrigin?: boolean }).confinedOrigin).toBe(origin)
    })
  }
})

describe('R3 explicit confined origin and delegated inheritance', () => {
  const setup = () => {
    writeAgentSessionsIndex([])
    writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }, { id: 'normal', name: 'Normal', slug: 'normal', createdAt: 1, updatedAt: 1 }])
  }
  test('ordinary low-level and automation creation never implicitly grants origin', () => {
    setup()
    expect(manager.createAgentSession('Low level', undefined, 'customer').confinedOrigin).toBeUndefined()
    const automation = manager.createAgentSession('Scheduled context', undefined, 'customer')
    expect(manager.updateAgentSessionMeta(automation.id, { sourceAutomationId: 'existing-schedule' }).confinedOrigin).toBeUndefined()
  })
  for (const marked of [false, true]) {
    test(`delegation inherits the persisted parent, not a caller grant (${marked})`, () => {
      setup()
      const parent = manager.createAgentSession('Parent', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: marked })
      const child = manager.createAgentSession('Child', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: true, parentSessionId: parent.id })
      const linked = manager.updateAgentSessionMeta(child.id, { parentSessionId: parent.id, confinedOrigin: true })
      expect(child.confinedOrigin).toBe(marked ? true : undefined)
      expect(linked.confinedOrigin).toBe(marked ? true : undefined)
      if (marked) {
        manager.updateAgentSessionMeta(parent.id, { confinedOrigin: undefined })
        expect(manager.updateAgentSessionMeta(child.id, { title: 'After parent revocation', confinedOrigin: true }).confinedOrigin).toBeUndefined()
      }
    })
  }
})

test('R3 persisted workspace-wide revocation clears origins without changing other workspaces', () => {
  writeAgentSessionsIndex([])
  writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }, { id: 'other', name: 'Other', slug: 'other', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }])
  const one = manager.createAgentSession('One', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: true })
  const two = manager.createAgentSession('Two', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: true })
  const other = manager.createAgentSession('Other', undefined, 'other', undefined, undefined, undefined, undefined, { confinedOrigin: true })
  manager.revokeConfinedOriginsForWorkspace('customer')
  expect(manager.getAgentSessionMeta(one.id)?.confinedOrigin).toBeUndefined()
  expect(manager.getAgentSessionMeta(two.id)?.confinedOrigin).toBeUndefined()
  expect(manager.getAgentSessionMeta(other.id)?.confinedOrigin).toBe(true)
})

test('R3 shared ordinary-context revoker persists before returning and preserves confined sessions', () => {
  writeAgentSessionsIndex([])
  writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }])
  const fresh = manager.createAgentSession('Fresh', undefined, 'customer', undefined, undefined, undefined, undefined, { confinedOrigin: true })
  expect(manager.revokeConfinedOriginForOrdinaryContext(fresh)?.confinedOrigin).toBe(true)
  writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'read-write', createdAt: 1, updatedAt: 2 }])
  expect(manager.revokeConfinedOriginForOrdinaryContext(fresh)?.confinedOrigin).toBeUndefined()
  expect(manager.getAgentSessionMeta(fresh.id)?.confinedOrigin).toBeUndefined()
})

test('R3 existing delegated markers cannot outlive or bypass their parent origin', () => {
  writeAgentWorkspacesIndex([{ id: 'customer', name: 'Customer', slug: 'customer', externalAccess: 'confined', createdAt: 1, updatedAt: 1 }])
  writeAgentSessionsIndex([
    { id: 'ordinary-parent', title: 'Parent', workspaceId: 'customer', createdAt: 1, updatedAt: 1 },
    { id: 'stale-child', title: 'Child', workspaceId: 'customer', parentSessionId: 'ordinary-parent', confinedOrigin: true, createdAt: 1, updatedAt: 1 },
    { id: 'stale-grandchild', title: 'Grandchild', workspaceId: 'customer', parentSessionId: 'stale-child', confinedOrigin: true, createdAt: 1, updatedAt: 1 },
  ])
  expect(manager.getAgentSessionMeta('stale-child')?.confinedOrigin).toBeUndefined()
  expect(manager.listAgentSessions().find(s => s.id === 'stale-grandchild')?.confinedOrigin).toBeUndefined()
  const child = manager.createAgentSession('Descendant', undefined, 'customer', undefined, undefined, undefined, undefined, { parentSessionId: 'stale-child' })
  expect(child.confinedOrigin).toBeUndefined()
})


describe('超大工具截图存储', () => {
  for (const format of ['pi', 'anthropic']) {
    test(`Given 超大 ${format} 工具结果 When 持久化 Then 剥离 base64 并保留截图附件和原消息`, () => {
      const sessionId = `screenshot-${format}`
      writeAgentSessionsIndex([{ id: sessionId, title: '截图', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
      writeAgentSessionJsonl(sessionId, [])
      const data = 'a'.repeat(300_000)
      const screenshots = [{ localPath: '/fixture/attachments/cua.png', filename: 'cua.png', mimeType: 'image/png', bytes: 225_000 }]
      const image = format === 'pi' ? { type: 'image', data, mimeType: 'image/png' } : { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
      const message = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cua', content: [image] }] }, tool_use_result: { screenshots } }
      manager.appendSDKMessages(sessionId, [message as unknown as SDKMessage])
      const raw = readFileSync(join(tempHome, '.proma/agent-sessions', `${sessionId}.jsonl`), 'utf8')
      const stored = JSON.parse(raw)
      expect(raw.length).toBeLessThan(256 * 1024)
      expect(stored.message.content[0].content[0]).toEqual({ type: 'image', ...(format === 'pi' ? { mimeType: 'image/png' } : {}), _truncated: true, _originalLength: data.length })
      expect(stored.tool_use_result.screenshots).toEqual(screenshots)
      expect(JSON.stringify(message)).toContain(data)
    })
  }
  test('Given 小于阈值的 Pi 图片 When 持久化 Then 不修改消息', () => {
    const sessionId = 'small-screenshot'
    writeAgentSessionsIndex([{ id: sessionId, title: '小截图', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(sessionId, [])
    const message = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cua', content: [{ type: 'image', data: 'a'.repeat(100), mimeType: 'image/png' }] }] }, tool_use_result: { screenshots: [] } }
    manager.appendSDKMessages(sessionId, [message as unknown as SDKMessage])
    expect(JSON.parse(readFileSync(join(tempHome, '.proma/agent-sessions', `${sessionId}.jsonl`), 'utf8'))).toEqual(message)
  })
})

describe('会话索引写盘合并与紧凑序列化', () => {
  test('Given 高频 updateAgentSessionMeta When 合并写入并显式 flush Then 索引落盘为紧凑 JSON 且 piEntryBindings 独立存于 sidecar', () => {
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const session = manager.createAgentSession('高频更新测试', undefined, 'workspace-a')

    manager.updateAgentSessionMeta(session.id, { title: '更新一', piEntryBindings: { a1: 'e1' } })
    manager.updateAgentSessionMeta(session.id, { title: '更新二', piEntryBindings: { a1: 'e1', a2: 'e2' } })
    expect(manager.getAgentSessionMeta(session.id)?.title).toBe('更新二')
    expect(manager.getAgentSessionMeta(session.id)?.piEntryBindings).toEqual({ a1: 'e1', a2: 'e2' })

    manager.flushAgentSessionsIndex()
    const raw = readFileSync(indexPath, 'utf-8')
    expect(raw.includes('\n')).toBe(false)
    const persisted = JSON.parse(raw) as { sessions: Array<{ id: string; title: string; piEntryBindings?: Record<string, string> }> }
    const saved = persisted.sessions.find((item) => item.id === session.id)
    expect(saved?.title).toBe('更新二')
    // piEntryBindings 已外置到单会话 sidecar，不再写入全局 agent-sessions.json
    expect(saved?.piEntryBindings).toBeUndefined()
    expect(manager.getAgentSessionPiEntryBindings(session.id)).toEqual({ a1: 'e1', a2: 'e2' })
    const sidecarPath = join(tempHome, '.proma', 'agent-sessions', `${session.id}.pi-bindings.json`)
    expect(JSON.parse(readFileSync(sidecarPath, 'utf-8'))).toEqual({ a1: 'e1', a2: 'e2' })

    // 仅合并 piEntryBindings 时直接更新 sidecar，不触发 agent-sessions.json 重写
    const beforeMtime = statSync(indexPath).mtimeMs
    manager.mergeAgentSessionPiEntryBindings(session.id, { a3: 'e3' })
    expect(manager.getAgentSessionPiEntryBindings(session.id)).toEqual({ a1: 'e1', a2: 'e2', a3: 'e3' })
    manager.flushAgentSessionsIndex()
    expect(statSync(indexPath).mtimeMs).toBe(beforeMtime)

    // 删除会话时同步清理 sidecar
    manager.deleteAgentSession(session.id)
    expect(existsSync(sidecarPath)).toBe(false)
  })
})
