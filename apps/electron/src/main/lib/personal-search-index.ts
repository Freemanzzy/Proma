import { existsSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentSessionMeta } from '@proma/shared'
import type {
  PersonalSearchHit,
  PersonalSearchQuery,
  PersonalSearchRebuildResult,
  PersonalSearchResponse,
} from '../../types/personal-control-plane'
import { getConfigDir } from './config-paths'
import { createRegularFileReadStream } from './personal-safe-file-read'
import { readJsonFileSafe } from './safe-file'

export const PERSONAL_SEARCH_DB_FILENAME = 'personal-search.sqlite'
export const DEFAULT_SEARCH_LIMIT = 50
export const MAX_SEARCH_LIMIT = 200
export const MAX_BODY_HITS_PER_SESSION = 2
const SNIPPET_CONTEXT_CHARS = 40
const DEFAULT_SYNC_BATCH_SIZE = 10
const CJK_REGEX = /[\u3400-\u9fff\uf900-\ufaff]/

export interface SqliteStatementLike {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
}

export interface SqliteDatabaseLike {
  exec(sql: string): void
  prepare(sql: string): SqliteStatementLike
  close?(): void
}

interface SqliteModuleLike {
  DatabaseSync: new (path: string) => SqliteDatabaseLike
}

interface SessionMetaRow {
  session_id: string
  title: string
  workspace_id: string | null
  parent_session_id: string | null
  source_automation_id: string | null
  archived: number
  updated_at: number
  file_mtime_ms: number
  file_size: number
}

interface MessageDocRow {
  session_id: string
  message_id: string
  role: string
  text: string
}

interface ParsedMessageRecord {
  messageId: string
  role: 'user' | 'assistant'
  text: string
}

interface AgentSessionsIndexFile {
  version?: number
  sessions?: AgentSessionMeta[]
}

export interface PersonalSearchIndexDeps {
  dbPath?: string
  configDir?: string
  sessionsIndexPath?: string
  sessionsDir?: string
  openDatabase?: (dbPath: string) => SqliteDatabaseLike
  readSessions?: () => AgentSessionMeta[]
  getSessionFilePath?: (sessionId: string) => string
  now?: () => number
  log?: (message: string) => void
}

export interface PersonalSearchSyncOptions {
  force?: boolean
  batchSize?: number
}

export interface PersonalSearchSyncResult {
  indexedSessions: number
  indexedMessages: number
  updatedSessions: number
  removedSessions: number
  elapsedMs: number
}

export interface PersonalSearchIndex {
  ensureStarted(): Promise<void>
  syncIndex(options?: PersonalSearchSyncOptions): Promise<PersonalSearchSyncResult>
  rebuild(): Promise<PersonalSearchRebuildResult>
  search(
    query: PersonalSearchQuery,
    opts?: { allowedWorkspaceIds?: string[] | null },
  ): Promise<PersonalSearchResponse>
  close(): void
}

function defaultOpenDatabase(dbPath: string): SqliteDatabaseLike {
  const sqlite = require('node:sqlite') as SqliteModuleLike
  return new sqlite.DatabaseSync(dbPath)
}

function isSafeSessionId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    sessionId !== '.' &&
    sessionId !== '..' &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !/[\x00-\x1f\x7f]/.test(sessionId)
  )
}

function isCorruptDatabaseError(error: unknown): boolean {
  if (!error) return false
  const message = error instanceof Error ? error.message : String(error)
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : ''
  return (
    /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed database schema|corrupt/i.test(
      `${code} ${message}`,
    )
  )
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function escapeFts5Phrase(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function computeSnippet(
  text: string,
  query: string,
): { snippet: string; matchStart: number; matchLength: number } | null {
  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  const idx = lowerText.indexOf(lowerQuery)
  if (idx === -1) return null

  const matchLength = query.length
  const snippetStart = Math.max(0, idx - SNIPPET_CONTEXT_CHARS)
  const snippetEnd = Math.min(text.length, idx + matchLength + SNIPPET_CONTEXT_CHARS)
  const prefix = snippetStart > 0 ? '...' : ''
  const suffix = snippetEnd < text.length ? '...' : ''
  const snippet = `${prefix}${text.slice(snippetStart, snippetEnd)}${suffix}`
  const matchStart = idx - snippetStart + prefix.length
  return { snippet, matchStart, matchLength }
}

function initSchema(db: SqliteDatabaseLike): void {
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 3000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions_meta (
      session_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_id TEXT,
      parent_session_id TEXT,
      source_automation_id TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      file_mtime_ms REAL NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT -1
    );
    CREATE INDEX IF NOT EXISTS sessions_meta_workspace_idx ON sessions_meta(workspace_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS messages_doc (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_doc_session_idx ON messages_doc(session_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      session_id UNINDEXED,
      message_id UNINDEXED,
      role UNINDEXED,
      text,
      tokenize='trigram'
    );
  `)
}

async function parseAgentJsonlFile(filePath: string): Promise<ParsedMessageRecord[]> {
  const stream = await createRegularFileReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  const records: ParsedMessageRecord[] = []

  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      let parsed: {
        role?: string
        id?: string
        uuid?: string
        content?: unknown
        type?: string
        message?: {
          role?: string
          id?: string
          content?: Array<{ type: string; text?: string }>
        }
      }
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }

      let role: 'user' | 'assistant' | null = null
      const messageId = parsed.id ?? parsed.uuid ?? parsed.message?.id ?? ''
      let textContent = ''

      if (!parsed.type && typeof parsed.content === 'string') {
        if (parsed.role !== 'user' && parsed.role !== 'assistant') continue
        role = parsed.role
        textContent = parsed.content
      } else if (parsed.type === 'user' || parsed.type === 'assistant') {
        role = parsed.type
        if (Array.isArray(parsed.message?.content)) {
          textContent = parsed.message.content
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text!)
            .join('\n')
        }
      }

      if (!role || !textContent) continue
      records.push({
        messageId,
        role,
        text: textContent,
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return records
}

export function createPersonalSearchIndex(deps: PersonalSearchIndexDeps = {}): PersonalSearchIndex {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((msg: string) => console.warn(msg))
  const openDatabase = deps.openDatabase ?? defaultOpenDatabase

  const getDbPath = () => deps.dbPath ?? join(deps.configDir ?? getConfigDir(), PERSONAL_SEARCH_DB_FILENAME)
  const getSessionsIndexPath = () =>
    deps.sessionsIndexPath ?? join(deps.configDir ?? getConfigDir(), 'agent-sessions.json')
  const getSessionsDir = () =>
    deps.sessionsDir ?? join(deps.configDir ?? getConfigDir(), 'agent-sessions')

  const readSessions =
    deps.readSessions ??
    (() => {
      const indexPath = getSessionsIndexPath()
      const data = readJsonFileSafe<AgentSessionsIndexFile>(indexPath)
      return Array.isArray(data?.sessions) ? data.sessions : []
    })

  const getSessionFilePath =
    deps.getSessionFilePath ?? ((sessionId: string) => join(getSessionsDir(), `${sessionId}.jsonl`))

  let db: SqliteDatabaseLike | null = null
  let indexState: 'ready' | 'indexing' | 'rebuilding' = 'ready'
  let hasSynced = false
  let activeSyncPromise: Promise<PersonalSearchSyncResult> | null = null

  function backupCorruptDatabase(dbPath: string): void {
    if (dbPath === ':memory:') return
    const ts = now()
    for (const suffix of ['', '-wal', '-shm']) {
      const source = `${dbPath}${suffix}`
      if (!existsSync(source)) continue
      const target = `${dbPath}.corrupt.${ts}${suffix}`
      try {
        renameSync(source, target)
      } catch (err) {
        log(`WARN [全文搜索索引] 损坏数据库备份失败，已保留原文件未删除: ${source} (${err instanceof Error ? err.message : String(err)})`)
        throw err
      }
    }
    log(`WARN [全文搜索索引] 检测到损坏数据库，已备份为 ${dbPath}.corrupt.${ts} 并重建`)
  }

  function closeDb(): void {
    if (!db) return
    try {
      db.close?.()
    } catch {
      // ignore close failures
    }
    db = null
  }

  function ensureDb(): SqliteDatabaseLike {
    if (db) return db

    const dbPath = getDbPath()
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }

    let instance: SqliteDatabaseLike | null = null
    try {
      instance = openDatabase(dbPath)
      initSchema(instance)
      db = instance
      return instance
    } catch (error) {
      try { instance?.close?.() } catch { /* ignore */ }
      instance = null
      if (!isCorruptDatabaseError(error) || dbPath === ':memory:') {
        throw error
      }
      backupCorruptDatabase(dbPath)
      const fresh = openDatabase(dbPath)
      initSchema(fresh)
      db = fresh
      hasSynced = false
      return fresh
    }
  }

  function withCorruptionRecovery<T>(fn: (database: SqliteDatabaseLike) => T): T {
    try {
      return fn(ensureDb())
    } catch (error) {
      const dbPath = getDbPath()
      if (!isCorruptDatabaseError(error) || dbPath === ':memory:') {
        throw error
      }
      closeDb()
      backupCorruptDatabase(dbPath)
      hasSynced = false
      return fn(ensureDb())
    }
  }

  function getCounts(database: SqliteDatabaseLike): { indexedSessions: number; indexedMessages: number } {
    const sessRow = database.prepare('SELECT COUNT(*) AS cnt FROM sessions_meta').get() as { cnt?: number } | undefined
    const msgRow = database.prepare('SELECT COUNT(*) AS cnt FROM messages_doc').get() as { cnt?: number } | undefined
    return {
      indexedSessions: Number(sessRow?.cnt ?? 0),
      indexedMessages: Number(msgRow?.cnt ?? 0),
    }
  }

  function upsertSessionMeta(database: SqliteDatabaseLike, session: AgentSessionMeta, mtimeMs: number, fileSize: number): void {
    database
      .prepare(`
        INSERT INTO sessions_meta (
          session_id, title, workspace_id, parent_session_id, source_automation_id, archived, updated_at, file_mtime_ms, file_size
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          title = excluded.title,
          workspace_id = excluded.workspace_id,
          parent_session_id = excluded.parent_session_id,
          source_automation_id = excluded.source_automation_id,
          archived = excluded.archived,
          updated_at = excluded.updated_at,
          file_mtime_ms = excluded.file_mtime_ms,
          file_size = excluded.file_size
      `)
      .run(
        session.id,
        session.title ?? '',
        session.workspaceId ?? null,
        session.parentSessionId ?? null,
        session.sourceAutomationId ?? null,
        session.archived ? 1 : 0,
        Number.isFinite(session.updatedAt) ? session.updatedAt : 0,
        mtimeMs,
        fileSize,
      )
  }

  function replaceSessionMessages(
    database: SqliteDatabaseLike,
    session: AgentSessionMeta,
    records: ParsedMessageRecord[],
    mtimeMs: number,
    fileSize: number,
  ): void {
    database.exec('BEGIN')
    try {
      database.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(session.id)
      database.prepare('DELETE FROM messages_doc WHERE session_id = ?').run(session.id)

      const insertDoc = database.prepare(
        'INSERT INTO messages_doc (session_id, message_id, role, text) VALUES (?, ?, ?, ?)',
      )
      const insertFts = database.prepare(
        'INSERT INTO messages_fts (session_id, message_id, role, text) VALUES (?, ?, ?, ?)',
      )
      for (const rec of records) {
        insertDoc.run(session.id, rec.messageId, rec.role, rec.text)
        insertFts.run(session.id, rec.messageId, rec.role, rec.text)
      }

      upsertSessionMeta(database, session, mtimeMs, fileSize)
      database.exec('COMMIT')
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  function deleteSession(database: SqliteDatabaseLike, sessionId: string): void {
    database.exec('BEGIN')
    try {
      database.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(sessionId)
      database.prepare('DELETE FROM messages_doc WHERE session_id = ?').run(sessionId)
      database.prepare('DELETE FROM sessions_meta WHERE session_id = ?').run(sessionId)
      database.exec('COMMIT')
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  async function runSync(options: PersonalSearchSyncOptions = {}, isRebuild = false): Promise<PersonalSearchSyncResult> {
    const startMs = now()
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_SYNC_BATCH_SIZE)
    const force = isRebuild || options.force === true

    indexState = isRebuild ? 'rebuilding' : 'indexing'
    let updatedSessions = 0
    let removedSessions = 0

    try {
      const database = ensureDb()

      if (isRebuild) {
        database.exec('BEGIN')
        try {
          database.exec('DELETE FROM messages_fts;')
          database.exec('DELETE FROM messages_doc;')
          database.exec('DELETE FROM sessions_meta;')
          database.exec('COMMIT')
        } catch (error) {
          try { database.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      }

      const sessions = readSessions().filter((s) => s && isSafeSessionId(s.id))
      const liveIds = new Set(sessions.map((s) => s.id))

      const existingRows = withCorruptionRecovery(
        (d) => d.prepare('SELECT * FROM sessions_meta').all() as SessionMetaRow[],
      )
      const existingById = new Map<string, SessionMetaRow>()
      for (const row of existingRows) {
        existingById.set(row.session_id, row)
      }

      // 清理已删除会话
      let processed = 0
      for (const row of existingRows) {
        if (!liveIds.has(row.session_id)) {
          withCorruptionRecovery((d) => deleteSession(d, row.session_id))
          removedSessions++
          processed++
          if (processed % batchSize === 0) await yieldEventLoop()
        }
      }

      // 增量同步当前会话
      for (const session of sessions) {
        try {
          const existing = existingById.get(session.id)
          const filePath = getSessionFilePath(session.id)

          let mtimeMs = 0
          let fileSize = -1
          let hasFile = false
          try {
            const stat = statSync(filePath)
            if (stat.isFile()) {
              hasFile = true
              mtimeMs = stat.mtimeMs
              fileSize = stat.size
            }
          } catch {
            hasFile = false
          }

          const metaUnchanged =
            !!existing &&
            existing.title === (session.title ?? '') &&
            (existing.workspace_id ?? undefined) === session.workspaceId &&
            (existing.parent_session_id ?? undefined) === session.parentSessionId &&
            (existing.source_automation_id ?? undefined) === session.sourceAutomationId &&
            existing.archived === (session.archived ? 1 : 0) &&
            existing.updated_at === (Number.isFinite(session.updatedAt) ? session.updatedAt : 0)

          const fileUnchanged =
            !force &&
            !!existing &&
            existing.file_mtime_ms === mtimeMs &&
            existing.file_size === fileSize

          if (fileUnchanged) {
            if (!metaUnchanged) {
              withCorruptionRecovery((d) => upsertSessionMeta(d, session, mtimeMs, fileSize))
              updatedSessions++
            }
          } else {
            const records = hasFile ? await parseAgentJsonlFile(filePath) : []
            withCorruptionRecovery((d) => replaceSessionMessages(d, session, records, mtimeMs, fileSize))
            updatedSessions++
          }
        } catch (error) {
          log(`WARN [全文搜索索引] 跳过会话 ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        }

        processed++
        if (processed % batchSize === 0) await yieldEventLoop()
      }

      hasSynced = true
      const counts = withCorruptionRecovery((d) => getCounts(d))
      return {
        ...counts,
        updatedSessions,
        removedSessions,
        elapsedMs: Math.max(0, now() - startMs),
      }
    } finally {
      indexState = 'ready'
    }
  }

  function syncIndex(options: PersonalSearchSyncOptions = {}): Promise<PersonalSearchSyncResult> {
    if (activeSyncPromise) return activeSyncPromise
    const promise = runSync(options, false).finally(() => {
      if (activeSyncPromise === promise) activeSyncPromise = null
    })
    activeSyncPromise = promise
    return promise
  }

  async function rebuild(): Promise<PersonalSearchRebuildResult> {
    if (activeSyncPromise) {
      await activeSyncPromise.catch(() => undefined)
    }
    const promise = runSync({ force: true }, true).finally(() => {
      if (activeSyncPromise === promise) activeSyncPromise = null
    })
    activeSyncPromise = promise
    const res = await promise
    return {
      ok: true,
      indexedSessions: res.indexedSessions,
      indexedMessages: res.indexedMessages,
      elapsedMs: res.elapsedMs,
    }
  }

  async function ensureStarted(): Promise<void> {
    ensureDb()
    if (!hasSynced) {
      await syncIndex()
    }
  }

  function buildMetaFilter(
    query: PersonalSearchQuery,
    allowedWorkspaceIds: string[] | null | undefined,
  ): { empty: boolean; sql: string; params: unknown[] } {
    const clauses: string[] = []
    const params: unknown[] = []

    if (allowedWorkspaceIds !== undefined && allowedWorkspaceIds !== null) {
      if (allowedWorkspaceIds.length === 0) {
        return { empty: true, sql: '', params: [] }
      }
      if (query.workspaceId && !allowedWorkspaceIds.includes(query.workspaceId)) {
        return { empty: true, sql: '', params: [] }
      }
      const placeholders = allowedWorkspaceIds.map(() => '?').join(', ')
      clauses.push(`m.workspace_id IN (${placeholders})`)
      params.push(...allowedWorkspaceIds)
    }

    if (query.workspaceId) {
      clauses.push('m.workspace_id = ?')
      params.push(query.workspaceId)
    }

    if (!query.includeArchived) {
      clauses.push('m.archived = 0')
    }

    if (query.hideAutomations) {
      clauses.push("(m.source_automation_id IS NULL OR m.source_automation_id = '')")
    }

    if (query.rootOnly) {
      clauses.push("(m.parent_session_id IS NULL OR m.parent_session_id = '')")
    }

    return {
      empty: false,
      sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    }
  }

  function toMetaHitBase(row: SessionMetaRow): Omit<PersonalSearchHit, 'messageId' | 'role' | 'snippet' | 'matchStart' | 'matchLength'> {
    return {
      sessionId: row.session_id,
      sessionTitle: row.title,
      ...(row.workspace_id !== null ? { workspaceId: row.workspace_id } : {}),
      ...(row.parent_session_id !== null ? { parentSessionId: row.parent_session_id } : {}),
      ...(row.source_automation_id !== null ? { sourceAutomationId: row.source_automation_id } : {}),
      archived: row.archived === 1,
      updatedAt: row.updated_at,
    }
  }

  async function search(
    input: PersonalSearchQuery,
    opts: { allowedWorkspaceIds?: string[] | null } = {},
  ): Promise<PersonalSearchResponse> {
    const startMs = now()
    if (!hasSynced && !activeSyncPromise) {
      await ensureStarted()
    }

    const rawQuery = typeof input?.query === 'string' ? input.query.trim() : ''
    const requestedLimit = typeof input?.limit === 'number' && Number.isFinite(input.limit)
      ? Math.floor(input.limit)
      : DEFAULT_SEARCH_LIMIT
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, requestedLimit))

    return withCorruptionRecovery((database) => {
      const counts = getCounts(database)
      const baseMeta = {
        totalIndexedMessages: counts.indexedMessages,
        indexedSessions: counts.indexedSessions,
        indexState,
      }
      if (!rawQuery) {
        return {
          hits: [],
          ...baseMeta,
          elapsedMs: Math.max(0, now() - startMs),
        }
      }

      const filter = buildMetaFilter(input, opts.allowedWorkspaceIds)
      if (filter.empty) {
        return {
          hits: [],
          ...baseMeta,
          elapsedMs: Math.max(0, now() - startMs),
        }
      }

      const candidateSessions = database
        .prepare(`SELECT m.* FROM sessions_meta m ${filter.sql} ORDER BY m.updated_at DESC`)
        .all(...filter.params) as SessionMetaRow[]

      if (candidateSessions.length === 0) {
        return {
          hits: [],
          ...baseMeta,
          elapsedMs: Math.max(0, now() - startMs),
        }
      }

      const sessionById = new Map<string, SessionMetaRow>()
      for (const row of candidateSessions) {
        sessionById.set(row.session_id, row)
      }

      // 标题命中
      const titleHitBySession = new Map<string, PersonalSearchHit>()
      for (const row of candidateSessions) {
        const snippet = computeSnippet(row.title, rawQuery)
        if (!snippet) continue
        titleHitBySession.set(row.session_id, {
          ...toMetaHitBase(row),
          role: 'title',
          snippet: snippet.snippet,
          matchStart: snippet.matchStart,
          matchLength: snippet.matchLength,
        })
      }

      // 正文检索（≥3 字符优先走 FTS5 trigram；<3 字符或 FTS5 无结果且含中文回退 LIKE）
      const whereBodyPrefix = filter.sql ? `${filter.sql} AND ` : 'WHERE '
      let bodyRows: MessageDocRow[] = []
      const rowLimit = Math.max(limit * 8, 200)

      if (rawQuery.length >= 3) {
        const ftsExpr = escapeFts5Phrase(rawQuery)
        try {
          bodyRows = database
            .prepare(`
              SELECT f.session_id, f.message_id, f.role, f.text
              FROM messages_fts f
              JOIN sessions_meta m ON m.session_id = f.session_id
              ${whereBodyPrefix} messages_fts MATCH ?
              ORDER BY m.updated_at DESC
              LIMIT ?
            `)
            .all(...filter.params, ftsExpr, rowLimit) as MessageDocRow[]
        } catch (error) {
          log(`WARN [全文搜索索引] FTS5 查询异常，回退 LIKE: ${error instanceof Error ? error.message : String(error)}`)
          bodyRows = []
        }

        if (bodyRows.length === 0 && CJK_REGEX.test(rawQuery)) {
          const likePattern = `%${escapeLikePattern(rawQuery)}%`
          bodyRows = database
            .prepare(`
              SELECT d.session_id, d.message_id, d.role, d.text
              FROM messages_doc d
              JOIN sessions_meta m ON m.session_id = d.session_id
              ${whereBodyPrefix} d.text LIKE ? ESCAPE '\\'
              ORDER BY m.updated_at DESC
              LIMIT ?
            `)
            .all(...filter.params, likePattern, rowLimit) as MessageDocRow[]
        }
      } else {
        const likePattern = `%${escapeLikePattern(rawQuery)}%`
        bodyRows = database
          .prepare(`
            SELECT d.session_id, d.message_id, d.role, d.text
            FROM messages_doc d
            JOIN sessions_meta m ON m.session_id = d.session_id
            ${whereBodyPrefix} d.text LIKE ? ESCAPE '\\'
            ORDER BY m.updated_at DESC
            LIMIT ?
          `)
          .all(...filter.params, likePattern, rowLimit) as MessageDocRow[]
      }

      // 按会话收集前 2 条正文命中并去重
      const bodyHitsBySession = new Map<string, PersonalSearchHit[]>()
      const seenMsgBySession = new Map<string, Set<string>>()

      for (const row of bodyRows) {
        const meta = sessionById.get(row.session_id)
        if (!meta) continue
        if (row.role !== 'user' && row.role !== 'assistant') continue

        const existingHits = bodyHitsBySession.get(row.session_id) ?? []
        if (existingHits.length >= MAX_BODY_HITS_PER_SESSION) continue

        const dedupKey = row.message_id || `${row.role}:${row.text.slice(0, 64)}`
        let seen = seenMsgBySession.get(row.session_id)
        if (!seen) {
          seen = new Set<string>()
          seenMsgBySession.set(row.session_id, seen)
        }
        if (seen.has(dedupKey)) continue

        const snippet = computeSnippet(row.text, rawQuery)
        if (!snippet) continue

        seen.add(dedupKey)
        existingHits.push({
          ...toMetaHitBase(meta),
          ...(row.message_id ? { messageId: row.message_id } : {}),
          role: row.role,
          snippet: snippet.snippet,
          matchStart: snippet.matchStart,
          matchLength: snippet.matchLength,
        })
        bodyHitsBySession.set(row.session_id, existingHits)
      }

      // 按会话 updatedAt 降序合并：每会话标题命中在前，随后前 2 条正文命中
      const hits: PersonalSearchHit[] = []
      for (const session of candidateSessions) {
        const titleHit = titleHitBySession.get(session.session_id)
        if (titleHit) {
          hits.push(titleHit)
          if (hits.length >= limit) break
        }
        const bodyHits = bodyHitsBySession.get(session.session_id)
        if (bodyHits) {
          for (const hit of bodyHits) {
            hits.push(hit)
            if (hits.length >= limit) break
          }
        }
        if (hits.length >= limit) break
      }

      return {
        hits,
        ...baseMeta,
        elapsedMs: Math.max(0, now() - startMs),
      }
    })
  }

  return {
    ensureStarted,
    syncIndex,
    rebuild,
    search,
    close: closeDb,
  }
}

let defaultIndex: PersonalSearchIndex | undefined

export function getDefaultPersonalSearchIndex(): PersonalSearchIndex {
  defaultIndex ??= createPersonalSearchIndex()
  return defaultIndex
}

export function searchPersonalSessionsFts(
  query: PersonalSearchQuery,
  opts?: { allowedWorkspaceIds?: string[] | null },
): Promise<PersonalSearchResponse> {
  return getDefaultPersonalSearchIndex().search(query, opts)
}

export function rebuildPersonalSearchIndex(): Promise<PersonalSearchRebuildResult> {
  return getDefaultPersonalSearchIndex().rebuild()
}

export function ensurePersonalSearchIndexStarted(): Promise<void> {
  return getDefaultPersonalSearchIndex().ensureStarted()
}

export function closePersonalSearchIndex(): void {
  defaultIndex?.close()
  defaultIndex = undefined
}
