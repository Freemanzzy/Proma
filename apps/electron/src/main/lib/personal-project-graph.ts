import { execFile } from 'node:child_process'
import { closeSync, existsSync, fstatSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import type {
  PersonalProjectGraphRequest,
  PersonalProjectGraphResponse,
  PersonalT3WatchItem,
  PersonalT3WatchSnapshot,
  ProjectGraphBlueprint,
  ProjectGraphEdge,
  ProjectGraphEdgeType,
  ProjectGraphGithubItem,
  ProjectGraphGoalShift,
  ProjectGraphLinkItem,
  ProjectGraphNode,
  ProjectGraphNodeStatus,
  ProjectGraphRepoRef,
  ProjectGraphStage,
} from '../../types/personal-control-plane'
import { getConfigDir } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import type { T3Notice, T3WatchState } from './personal-t3-watch'

export const PROJECT_GRAPH_RELATIVE_PATH = join('workspace-files', '.context', 'project-graph.json')
export const MAX_PROJECT_GRAPH_BYTES = 512 * 1024
export const MAX_GH_OUTPUT_BYTES = 2 * 1024 * 1024
export const GH_TIMEOUT_MS = 10_000
export const GH_CACHE_TTL_MS = 5 * 60 * 1000
export const MAX_T3_WATCH_FILE_BYTES = 4 * 1024 * 1024

const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const GH_DISABLED_ISSUES_PATTERN = /\brepository has disabled issues\b/i
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/
const VALID_NODE_STATUSES = new Set<ProjectGraphNodeStatus>([
  'waiting-me',
  'waiting-jimmy',
  'in-progress',
  'shipped',
  'parked',
  'superseded',
])
const VALID_NODE_BANDS = new Set<ProjectGraphNode['band']>(['foundation', 'pipeline'])
const VALID_NODE_KINDS = new Set<NonNullable<ProjectGraphNode['kind']>>(['milestone', 'task', 'blocker'])
const VALID_EDGE_TYPES = new Set<ProjectGraphEdgeType>(['depends', 'blocks', 'replaces', 'evolves', 'splits'])

export type GhExecFn = (
  args: string[],
  options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
) => Promise<{ stdout: string; stderr: string }>

export interface GithubCacheEntry {
  fetchedAt: number
  items: Record<string, ProjectGraphGithubItem>
  error?: string
}

export interface LoadPersonalProjectGraphDeps {
  workspacesDir?: string
  configDir?: string
  resolveWorkspaceDir?: (workspaceSlug: string) => string | null
  execGh?: GhExecFn
  now?: () => number
  cacheTtlMs?: number
  cache?: Map<string, GithubCacheEntry>
  log?: (message: string) => void
}

const defaultGithubCache = new Map<string, GithubCacheEntry>()

const defaultExecGh: GhExecFn = (args, options) =>
  new Promise((resolve, reject) => {
    execFile('gh', args, { ...options, shell: false }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stderr }))
        return
      }
      resolve({ stdout, stderr })
    })
  })

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isValidGithubRepo(value: unknown): value is string {
  if (typeof value !== 'string' || !GITHUB_REPO_PATTERN.test(value)) return false
  const [owner, repo] = value.split('/')
  if (!owner || !repo) return false
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return false
  if (owner.startsWith('-') || repo.startsWith('-')) return false
  return true
}

function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  // 允许不含协议头的相对路径，拒绝 javascript:/data:/vbscript: 等危险 scheme
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
}

function isSafeHttpUrl(url: unknown): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim()) && !CONTROL_CHAR_REGEX.test(url)
}

function isValidWorkspaceSlug(slug: unknown): slug is string {
  if (typeof slug !== 'string') return false
  if (!slug || slug.length > 128) return false
  if (slug === '.' || slug === '..') return false
  if (slug.includes('/') || slug.includes('\\') || CONTROL_CHAR_REGEX.test(slug)) return false
  return true
}

function isStrictlyInside(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function parseLinkItems(raw: unknown): ProjectGraphLinkItem[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return null
  const result: ProjectGraphLinkItem[] = []
  for (const item of raw) {
    if (!isPlainObject(item) || !isNonEmptyString(item.label)) return null
    if (item.url !== undefined) {
      if (typeof item.url !== 'string' || !isSafeLinkUrl(item.url)) return null
    }
    if (item.tag !== undefined && typeof item.tag !== 'string') return null
    result.push({
      label: item.label,
      ...(item.url !== undefined ? { url: item.url } : {}),
      ...(item.tag !== undefined ? { tag: item.tag } : {}),
    })
  }
  return result
}

function parseStringArray(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) return null
  return [...raw]
}

function parsePositiveIntArray(raw: unknown): number[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0)) {
    return null
  }
  return [...raw]
}

/**
 * 严格校验 project-graph.json 蓝图结构；非法返回 null，合法返回归一化后的对象副本。
 */
export function validateProjectGraphBlueprint(raw: unknown): ProjectGraphBlueprint | null {
  if (!isPlainObject(raw)) return null
  if (raw.version !== 1) return null

  if (!isPlainObject(raw.project)) return null
  if (!isNonEmptyString(raw.project.slug) || !isNonEmptyString(raw.project.name)) return null
  if (raw.project.snapshotAt !== undefined && typeof raw.project.snapshotAt !== 'string') return null

  const repos: ProjectGraphRepoRef[] = []
  const repoIds = new Set<string>()
  if (raw.project.repos !== undefined) {
    if (!Array.isArray(raw.project.repos)) return null
    for (const repo of raw.project.repos) {
      if (!isPlainObject(repo)) return null
      if (!isNonEmptyString(repo.id) || repoIds.has(repo.id)) return null
      if (!isValidGithubRepo(repo.github)) return null
      if (repo.role !== undefined && typeof repo.role !== 'string') return null
      repoIds.add(repo.id)
      repos.push({
        id: repo.id,
        github: repo.github,
        ...(repo.role !== undefined ? { role: repo.role } : {}),
      })
    }
  }

  if (!Array.isArray(raw.stages)) return null
  const stages: ProjectGraphStage[] = []
  const stageIds = new Set<string>()
  for (const stage of raw.stages) {
    if (!isPlainObject(stage)) return null
    if (!isNonEmptyString(stage.id) || stageIds.has(stage.id)) return null
    if (!isNonEmptyString(stage.title)) return null
    if (stage.subtitle !== undefined && typeof stage.subtitle !== 'string') return null
    stageIds.add(stage.id)
    stages.push({
      id: stage.id,
      title: stage.title,
      ...(stage.subtitle !== undefined ? { subtitle: stage.subtitle } : {}),
    })
  }

  if (!Array.isArray(raw.nodes)) return null
  const nodes: ProjectGraphNode[] = []
  const nodeIds = new Set<string>()
  for (const node of raw.nodes) {
    if (!isPlainObject(node)) return null
    if (!isNonEmptyString(node.id) || nodeIds.has(node.id)) return null
    if (typeof node.band !== 'string' || !VALID_NODE_BANDS.has(node.band as ProjectGraphNode['band'])) return null
    if (node.stage !== undefined) {
      if (!isNonEmptyString(node.stage)) return null
      if (!stageIds.has(node.stage)) return null
    }
    if (node.col !== undefined && (typeof node.col !== 'number' || !Number.isFinite(node.col))) return null
    if (node.row !== undefined && (typeof node.row !== 'number' || !Number.isFinite(node.row))) return null
    if (node.kind !== undefined && (typeof node.kind !== 'string' || !VALID_NODE_KINDS.has(node.kind as NonNullable<ProjectGraphNode['kind']>))) {
      return null
    }
    if (!isNonEmptyString(node.title)) return null
    if (node.code !== undefined && typeof node.code !== 'string') return null
    if (node.owner !== undefined && typeof node.owner !== 'string') return null
    if (typeof node.status !== 'string' || !VALID_NODE_STATUSES.has(node.status as ProjectGraphNodeStatus)) return null
    if (typeof node.summary !== 'string') return null
    if (node.githubRepoId !== undefined) {
      if (!isNonEmptyString(node.githubRepoId) || !repoIds.has(node.githubRepoId)) return null
    }

    const issues = parsePositiveIntArray(node.issues)
    if (issues === null) return null
    const prs = parsePositiveIntArray(node.prs)
    if (prs === null) return null
    const openItems = parseLinkItems(node.openItems)
    if (openItems === null) return null
    const shippedItems = parseLinkItems(node.shippedItems)
    if (shippedItems === null) return null
    const docs = parseStringArray(node.docs)
    if (docs === null) return null
    const keywords = parseStringArray(node.keywords)
    if (keywords === null) return null

    nodeIds.add(node.id)
    nodes.push({
      id: node.id,
      band: node.band as ProjectGraphNode['band'],
      ...(node.stage !== undefined ? { stage: node.stage } : {}),
      ...(node.col !== undefined ? { col: node.col } : {}),
      ...(node.row !== undefined ? { row: node.row } : {}),
      ...(node.kind !== undefined ? { kind: node.kind as NonNullable<ProjectGraphNode['kind']> } : {}),
      title: node.title,
      ...(node.code !== undefined ? { code: node.code } : {}),
      ...(node.owner !== undefined ? { owner: node.owner } : {}),
      status: node.status as ProjectGraphNodeStatus,
      summary: node.summary,
      ...(node.githubRepoId !== undefined ? { githubRepoId: node.githubRepoId } : {}),
      ...(issues !== undefined ? { issues } : {}),
      ...(prs !== undefined ? { prs } : {}),
      ...(openItems !== undefined ? { openItems } : {}),
      ...(shippedItems !== undefined ? { shippedItems } : {}),
      ...(docs !== undefined ? { docs } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
    })
  }

  if (!Array.isArray(raw.edges)) return null
  const edges: ProjectGraphEdge[] = []
  for (const edge of raw.edges) {
    if (!isPlainObject(edge)) return null
    if (!isNonEmptyString(edge.from) || !isNonEmptyString(edge.to)) return null
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) return null
    if (typeof edge.type !== 'string' || !VALID_EDGE_TYPES.has(edge.type as ProjectGraphEdgeType)) return null
    if (edge.label !== undefined && typeof edge.label !== 'string') return null
    edges.push({
      from: edge.from,
      to: edge.to,
      type: edge.type as ProjectGraphEdgeType,
      ...(edge.label !== undefined ? { label: edge.label } : {}),
    })
  }

  if (!Array.isArray(raw.goalShifts)) return null
  const goalShifts: ProjectGraphGoalShift[] = []
  for (const shift of raw.goalShifts) {
    if (!isPlainObject(shift)) return null
    if (
      typeof shift.date !== 'string' ||
      typeof shift.node !== 'string' ||
      typeof shift.tag !== 'string' ||
      typeof shift.title !== 'string' ||
      typeof shift.reason !== 'string'
    ) {
      return null
    }
    goalShifts.push({
      date: shift.date,
      node: shift.node,
      tag: shift.tag,
      title: shift.title,
      reason: shift.reason,
    })
  }

  return {
    version: 1,
    project: {
      slug: raw.project.slug,
      name: raw.project.name,
      ...(raw.project.snapshotAt !== undefined ? { snapshotAt: raw.project.snapshotAt } : {}),
      ...(raw.project.repos !== undefined ? { repos } : {}),
    },
    stages,
    nodes,
    edges,
    goalShifts,
  }
}

function isGhDisabledIssuesError(error: unknown): boolean {
  if (!error) return false
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const stderr =
    typeof error === 'object' && 'stderr' in error && typeof (error as { stderr?: unknown }).stderr === 'string'
      ? (error as { stderr: string }).stderr
      : ''
  return GH_DISABLED_ISSUES_PATTERN.test(message) || GH_DISABLED_ISSUES_PATTERN.test(stderr)
}

function normalizeGhState(raw: unknown): ProjectGraphGithubItem['state'] {
  if (typeof raw !== 'string') return 'OPEN'
  const upper = raw.toUpperCase()
  if (upper === 'CLOSED' || upper === 'MERGED') return upper
  return 'OPEN'
}

async function fetchRepoGithubItems(
  repo: string,
  execGh: GhExecFn,
  now: () => number,
  cache: Map<string, GithubCacheEntry>,
  cacheTtlMs: number,
  refreshRemote: boolean,
): Promise<{ items: Record<string, ProjectGraphGithubItem>; error?: string; fetchedAt: number }> {
  const currentTime = now()
  if (!refreshRemote) {
    const cached = cache.get(repo)
    if (cached && currentTime - cached.fetchedAt < cacheTtlMs) {
      return { items: cached.items, error: cached.error, fetchedAt: cached.fetchedAt }
    }
  }

  const items: Record<string, ProjectGraphGithubItem> = {}
  const errors: string[] = []

  for (const kind of ['issue', 'pr'] as const) {
    try {
      const { stdout } = await execGh(
        [
          '--repo',
          repo,
          kind,
          'list',
          '--state',
          'open',
          '--limit',
          '40',
          '--json',
          'number,title,state,url,updatedAt',
        ],
        {
          timeout: GH_TIMEOUT_MS,
          maxBuffer: MAX_GH_OUTPUT_BYTES,
          encoding: 'utf8',
        },
      )
      const parsed: unknown = JSON.parse(stdout)
      if (!Array.isArray(parsed)) {
        errors.push(`${repo} (${kind}): 返回格式异常`)
        continue
      }
      for (const entry of parsed) {
        if (!isPlainObject(entry)) continue
        const number = entry.number
        if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) continue
        if (typeof entry.title !== 'string') continue
        const url = isSafeHttpUrl(entry.url) ? entry.url : ''
        const updatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : ''
        const key = `${repo}#${number}`
        items[key] = {
          key,
          repo,
          number,
          kind,
          state: normalizeGhState(entry.state),
          title: entry.title,
          url,
          updatedAt,
        }
      }
    } catch (error) {
      // GitHub Fork 等仓库常默认关闭 Issues；视为预期空结果而非远端故障，继续返回 PR 结果
      if (kind === 'issue' && isGhDisabledIssuesError(error)) {
        continue
      }
      const msg = error instanceof Error ? error.message : String(error)
      errors.push(`${repo} (${kind}): ${msg}`)
    }
  }

  const entry: GithubCacheEntry = {
    fetchedAt: now(),
    items,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  }
  cache.set(repo, entry)
  return { items: entry.items, error: entry.error, fetchedAt: entry.fetchedAt }
}

/**
 * 只读读取 personal-t3-watches.json 快照；文件缺失或解析失败时静默返回空快照。
 */
export function readPersonalT3WatchSnapshot(configDir?: string): PersonalT3WatchSnapshot {
  const dir = configDir ?? getConfigDir()
  const filePath = join(dir, 'personal-t3-watches.json')

  let fd: number | undefined
  try {
    fd = openRegularFileSync(filePath)
    const stat = fstatSync(fd)
    if (stat.size > MAX_T3_WATCH_FILE_BYTES) {
      return { watches: [], updatedAt: Date.now() }
    }
    const raw: unknown = JSON.parse(readFileSync(fd, 'utf-8'))
    if (!isPlainObject(raw)) {
      return { watches: [], updatedAt: stat.mtimeMs }
    }
    const state = raw as Partial<T3WatchState>
    if (state.version !== 1 || !Array.isArray(state.watches)) {
      return { watches: [], updatedAt: stat.mtimeMs }
    }

    const latestNoticeByKey = new Map<string, T3Notice>()
    if (Array.isArray(state.notices)) {
      for (const notice of state.notices) {
        if (isPlainObject(notice) && typeof notice.sessionId === 'string' && typeof notice.threadId === 'string') {
          latestNoticeByKey.set(`${notice.sessionId}\0${notice.threadId}`, notice as unknown as T3Notice)
        }
      }
    }

    const watches: PersonalT3WatchItem[] = []
    for (const w of state.watches) {
      if (!isPlainObject(w)) continue
      if (typeof w.sessionId !== 'string' || typeof w.threadId !== 'string' || !Number.isFinite(w.addedAt)) {
        continue
      }
      const notice = latestNoticeByKey.get(`${w.sessionId}\0${w.threadId}`)
      const thread = notice?.thread
      const note = typeof w.note === 'string' ? w.note : undefined
      const pending = w.pending === true
      const questionIds = Array.isArray(w.pendingQuestionRequestIds) ? w.pendingQuestionRequestIds : undefined

      watches.push({
        threadId: w.threadId,
        parentSessionId: w.sessionId,
        title: thread?.title || note || w.threadId,
        ...(thread?.status ? { status: thread.status } : pending ? { status: 'pending' } : {}),
        ...(thread ? { activeRunId: thread.activeRunId } : {}),
        pendingRequestCount: thread?.pendingRequestCount ?? (pending ? Math.max(1, questionIds?.length ?? 0) : 0),
        ...(note !== undefined ? { note } : {}),
        ...(thread?.branch ? { branch: thread.branch } : {}),
        ...(thread?.worktreePath ? { worktreePath: thread.worktreePath } : {}),
        registeredAt: w.addedAt as number,
        updatedAt: stat.mtimeMs,
      })
    }

    return {
      watches,
      updatedAt: stat.mtimeMs,
    }
  } catch {
    return {
      watches: [],
      updatedAt: Date.now(),
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export async function loadPersonalProjectGraph(
  input: PersonalProjectGraphRequest,
  deps: LoadPersonalProjectGraphDeps = {},
): Promise<PersonalProjectGraphResponse> {
  const workspaceSlug = input?.workspaceSlug
  if (!isValidWorkspaceSlug(workspaceSlug)) {
    return { exists: true, workspaceSlug: typeof workspaceSlug === 'string' ? workspaceSlug : '', error: '无效的工作区 slug' }
  }

  const now = deps.now ?? Date.now
  const workspacesDir = deps.workspacesDir ?? join(deps.configDir ?? getConfigDir(), 'agent-workspaces')
  const candidateWsDir = deps.resolveWorkspaceDir
    ? deps.resolveWorkspaceDir(workspaceSlug)
    : join(workspacesDir, workspaceSlug)

  if (!candidateWsDir) {
    return { exists: false, workspaceSlug }
  }

  let realWsDir: string
  try {
    realWsDir = realpathSync(candidateWsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { exists: false, workspaceSlug }
    }
    return { exists: true, workspaceSlug, error: '无法解析工作区目录路径' }
  }

  const candidateFilePath = join(candidateWsDir, PROJECT_GRAPH_RELATIVE_PATH)
  let fileLstat
  try {
    fileLstat = lstatSync(candidateFilePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      // 还需要区分父目录符号链接越界导致 ENOENT 的情况
      if (!existsSync(candidateWsDir)) {
        return { exists: false, workspaceSlug }
      }
      return { exists: false, workspaceSlug }
    }
    return { exists: true, workspaceSlug, error: '无法读取 project-graph.json 状态' }
  }

  let realFilePath: string
  try {
    realFilePath = realpathSync(candidateFilePath)
  } catch {
    // 符号链接悬空等情况视为非法越界/损坏
    return {
      exists: true,
      workspaceSlug,
      error: fileLstat.isSymbolicLink()
        ? '拒绝读取无效或越界的符号链接 project-graph.json'
        : '无法解析 project-graph.json 路径',
    }
  }

  if (!isStrictlyInside(realWsDir, realFilePath)) {
    return { exists: true, workspaceSlug, error: '路径越界：project-graph.json 必须严格位于工作区目录下' }
  }

  let rawText: string
  let fd: number | undefined
  try {
    fd = openRegularFileSync(realFilePath)
    const stat = fstatSync(fd)
    if (stat.size > MAX_PROJECT_GRAPH_BYTES) {
      return { exists: true, workspaceSlug, error: `project-graph.json 超过大小上限 (${MAX_PROJECT_GRAPH_BYTES} bytes)` }
    }
    rawText = readFileSync(fd, 'utf-8')
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { exists: true, workspaceSlug, error: `读取 project-graph.json 失败: ${msg}` }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch {
    return { exists: true, workspaceSlug, error: 'project-graph.json JSON 解析失败' }
  }

  const blueprint = validateProjectGraphBlueprint(parsedJson)
  if (!blueprint) {
    return { exists: true, workspaceSlug, error: 'project-graph.json schema 校验失败' }
  }

  const t3Watches = readPersonalT3WatchSnapshot(deps.configDir).watches

  const repos = [...new Set((blueprint.project.repos ?? []).map((r) => r.github).filter(isValidGithubRepo))]
  if (repos.length === 0) {
    return {
      exists: true,
      workspaceSlug,
      blueprint,
      githubItems: {},
      t3Watches,
      fetchedAt: now(),
    }
  }

  const execGh = deps.execGh ?? defaultExecGh
  const cache = deps.cache ?? defaultGithubCache
  const cacheTtlMs = deps.cacheTtlMs ?? GH_CACHE_TTL_MS
  const githubItems: Record<string, ProjectGraphGithubItem> = {}
  const remoteErrors: string[] = []
  let fetchedAt = now()

  const results = await Promise.all(
    repos.map((repo) => fetchRepoGithubItems(repo, execGh, now, cache, cacheTtlMs, input.refreshRemote === true)),
  )

  for (const res of results) {
    Object.assign(githubItems, res.items)
    if (res.error) remoteErrors.push(res.error)
    if (res.fetchedAt < fetchedAt) fetchedAt = res.fetchedAt
  }

  return {
    exists: true,
    workspaceSlug,
    blueprint,
    githubItems,
    t3Watches,
    fetchedAt,
    ...(remoteErrors.length > 0 ? { remoteError: remoteErrors.join(' | ') } : {}),
  }
}
