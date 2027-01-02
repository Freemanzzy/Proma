import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import { createPersonalSearchIndex } from './personal-search-index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-fts-'))
  tempDirs.push(dir)
  return dir
}

function makeSession(overrides: Partial<AgentSessionMeta> & { id: string; title: string }): AgentSessionMeta {
  return {
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function writeJsonl(dir: string, sessionId: string, lines: string[], mtimeSec?: number): string {
  const sessionsDir = join(dir, 'agent-sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const filePath = join(sessionsDir, `${sessionId}.jsonl`)
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
  if (mtimeSec !== undefined) {
    utimesSync(filePath, mtimeSec, mtimeSec)
  }
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('personal-search-index', () => {
  test('supports FTS5 trigram search (3+ chars CJK/English), 2-char CJK LIKE fallback, escaping, and exact snippets', async () => {
    const dir = makeTempDir()
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's1', title: 'Daviena 部署排查', workspaceId: 'ws-a', updatedAt: 5000 }),
      makeSession({ id: 's2', title: '普通会话', workspaceId: 'ws-a', updatedAt: 4000 }),
    ]
    writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 2, sessions }), 'utf-8')

    writeJsonl(dir, 's1', [
      JSON.stringify({ role: 'user', id: 'm1', content: '请检查一下前半段填充字符用来验证上下文窗口是否恰好保留四十个字符左右然后出现关键词控制面索引与末尾填充字符用于验证截断。' }),
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm2', content: [{ type: 'text', text: '已确认 FTS5 trigram and "quoted" 100%_token 正常。' }] },
      }),
      '{corrupt line skipped',
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm3', content: [{ type: 'text', text: '第二条关于控制面索引的补充命中。' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm4', content: [{ type: 'text', text: '第三条关于控制面索引应该被每会话上限2截断。' }] },
      }),
    ])
    writeJsonl(dir, 's2', [
      JSON.stringify({ role: 'user', id: 'm5', content: '这里只有两字词：达人 排期已经确认。' }),
    ])

    const index = createPersonalSearchIndex({ configDir: dir })
    try {
      const rebuildRes = await index.rebuild()
      expect(rebuildRes.ok).toBe(true)
      expect(rebuildRes.indexedSessions).toBe(2)
      expect(rebuildRes.indexedMessages).toBe(5)

      // 3+ 字中文 FTS5 搜索 + 每会话最多 2 条正文命中 + 精确 snippet 偏移
      const cjkRes = await index.search({ query: '控制面索引' })
      expect(cjkRes.totalIndexedMessages).toBe(5)
      expect(cjkRes.indexedSessions).toBe(2)
      expect(cjkRes.hits.length).toBe(2)
      for (const hit of cjkRes.hits) {
        expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe('控制面索引')
      }

      // 英文大小写不敏感 + 特殊字符引号转义
      const engRes = await index.search({ query: 'TRIGRAM' })
      expect(engRes.hits.length).toBe(1)
      expect(engRes.hits[0]?.messageId).toBe('m2')

      const quotedRes = await index.search({ query: '"quoted"' })
      expect(quotedRes.hits.length).toBe(1)
      expect(quotedRes.hits[0]?.snippet.slice(quotedRes.hits[0]!.matchStart, quotedRes.hits[0]!.matchStart + quotedRes.hits[0]!.matchLength)).toBe('"quoted"')

      // LIKE 通配符转义（100%_token 不应误匹配其他字符）
      const specialRes = await index.search({ query: '100%_token' })
      expect(specialRes.hits.length).toBe(1)

      // 2 字中文走 LIKE 兜底
      const twoCharRes = await index.search({ query: '达人' })
      expect(twoCharRes.hits.length).toBe(1)
      expect(twoCharRes.hits[0]?.sessionId).toBe('s2')
      expect(twoCharRes.hits[0]?.snippet.slice(twoCharRes.hits[0]!.matchStart, twoCharRes.hits[0]!.matchStart + twoCharRes.hits[0]!.matchLength)).toBe('达人')

      // 标题命中 + 正文命中合并
      const mergeRes = await index.search({ query: 'Daviena' })
      expect(mergeRes.hits.length).toBe(1)
      expect(mergeRes.hits[0]?.role).toBe('title')
      expect(mergeRes.hits[0]?.sessionId).toBe('s1')
    } finally {
      index.close()
    }
  })

  test('applies workspace, archived, automation, rootOnly filters and fail-closed allowedWorkspaceIds', async () => {
    const dir = makeTempDir()
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 'root-a', title: '报告', workspaceId: 'ws-a', updatedAt: 500 }),
      makeSession({ id: 'child-a', title: '报告', workspaceId: 'ws-a', parentSessionId: 'root-a', updatedAt: 400 }),
      makeSession({ id: 'auto-a', title: '报告', workspaceId: 'ws-a', sourceAutomationId: 'auto-1', updatedAt: 300 }),
      makeSession({ id: 'arch-a', title: '报告', workspaceId: 'ws-a', archived: true, updatedAt: 200 }),
      makeSession({ id: 'root-b', title: '报告', workspaceId: 'ws-b', updatedAt: 100 }),
      makeSession({ id: 'no-ws', title: '报告', updatedAt: 50 }),
    ]
    writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 2, sessions }), 'utf-8')
    for (const s of sessions) {
      writeJsonl(dir, s.id, [JSON.stringify({ role: 'user', id: `${s.id}-m1`, content: '统一检索词 alpha' })])
    }

    const index = createPersonalSearchIndex({ configDir: dir })
    try {
      await index.rebuild()

      // 默认排除归档
      const allActive = await index.search({ query: 'alpha' })
      expect(allActive.hits.map((h) => h.sessionId)).toEqual(['root-a', 'child-a', 'auto-a', 'root-b', 'no-ws'])

      // 包含归档
      const withArch = await index.search({ query: 'alpha', includeArchived: true })
      expect(withArch.hits.map((h) => h.sessionId)).toContain('arch-a')

      // 隐藏自动化 + 仅主会话
      const rootNoAuto = await index.search({ query: 'alpha', hideAutomations: true, rootOnly: true })
      expect(rootNoAuto.hits.map((h) => h.sessionId)).toEqual(['root-a', 'root-b', 'no-ws'])

      // 按 workspaceId 过滤
      const wsB = await index.search({ query: 'alpha', workspaceId: 'ws-b' })
      expect(wsB.hits.map((h) => h.sessionId)).toEqual(['root-b'])

      // allowedWorkspaceIds Fail-closed: 空数组返回空
      const denyAll = await index.search({ query: 'alpha' }, { allowedWorkspaceIds: [] })
      expect(denyAll.hits).toEqual([])

      // allowedWorkspaceIds 白名单不包含无 workspaceId 的会话
      const onlyA = await index.search({ query: 'alpha' }, { allowedWorkspaceIds: ['ws-a'] })
      expect(onlyA.hits.map((h) => h.sessionId)).toEqual(['root-a', 'child-a', 'auto-a'])

      // 请求的 workspaceId 不在白名单中返回空
      const mismatch = await index.search({ query: 'alpha', workspaceId: 'ws-b' }, { allowedWorkspaceIds: ['ws-a'] })
      expect(mismatch.hits).toEqual([])
    } finally {
      index.close()
    }
  })

  test('performs incremental updates based on mtimeMs/size and removes deleted sessions', async () => {
    const dir = makeTempDir()
    let sessions: AgentSessionMeta[] = [
      makeSession({ id: 'keep', title: '初始标题', workspaceId: 'ws-a', updatedAt: 100 }),
      makeSession({ id: 'remove-me', title: '待删除', workspaceId: 'ws-a', updatedAt: 200 }),
    ]
    writeJsonl(dir, 'keep', [JSON.stringify({ role: 'user', id: 'k1', content: 'oldphrase token' })], 1700000000)
    writeJsonl(dir, 'remove-me', [JSON.stringify({ role: 'user', id: 'r1', content: 'deleteme token' })], 1700000000)

    const index = createPersonalSearchIndex({
      configDir: dir,
      readSessions: () => sessions,
    })
    try {
      const first = await index.syncIndex()
      expect(first.indexedSessions).toBe(2)
      expect(first.updatedSessions).toBe(2)
      expect((await index.search({ query: 'oldphrase' })).hits.length).toBe(1)
      expect((await index.search({ query: 'deleteme' })).hits.length).toBe(1)

      // 无变更再次同步：0 更新 0 删除
      const noop = await index.syncIndex()
      expect(noop.updatedSessions).toBe(0)
      expect(noop.removedSessions).toBe(0)

      // 更新 keep 文件内容并删除 remove-me
      writeJsonl(dir, 'keep', [JSON.stringify({ role: 'user', id: 'k1', content: 'newphrase updated token' })], 1700000100)
      sessions = [makeSession({ id: 'keep', title: '新标题', workspaceId: 'ws-a', updatedAt: 300 })]

      const delta = await index.syncIndex()
      expect(delta.updatedSessions).toBe(1)
      expect(delta.removedSessions).toBe(1)
      expect(delta.indexedSessions).toBe(1)
      expect((await index.search({ query: 'oldphrase' })).hits.length).toBe(0)
      expect((await index.search({ query: 'newphrase' })).hits.length).toBe(1)
      expect((await index.search({ query: 'deleteme' })).hits.length).toBe(0)
      expect((await index.search({ query: '新标题' })).hits.length).toBe(1)
    } finally {
      index.close()
    }
  })

  test('backs up corrupt sqlite file as .corrupt.<ts> and rebuilds cleanly', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'personal-search.sqlite')
    writeFileSync(dbPath, 'not a sqlite database!!!', 'utf-8')
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's1', title: '恢复测试', workspaceId: 'ws-a', updatedAt: 100 }),
    ]
    writeJsonl(dir, 's1', [JSON.stringify({ role: 'user', id: 'm1', content: 'recovered payload' })])

    const warnings: string[] = []
    const index = createPersonalSearchIndex({
      configDir: dir,
      dbPath,
      readSessions: () => sessions,
      now: () => 1700000999000,
      log: (msg) => warnings.push(msg),
    })
    try {
      await index.rebuild()
      const res = await index.search({ query: 'recovered' })
      expect(res.hits.length).toBe(1)
      expect(warnings.some((w) => w.includes('corrupt'))).toBe(true)
      const files = readdirSync(dir)
      expect(files.some((f) => f.startsWith('personal-search.sqlite.corrupt.'))).toBe(true)
    } finally {
      index.close()
    }
  })
})
