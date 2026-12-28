/** Offline-only workspace reorganization. Never import managers with implicit index migrations here.
 * The small create/move ports below are parity-tested against the upstream managers.
 */
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync,
  readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace, Automation } from '@proma/shared'
import { writeJsonFileAtomic } from './safe-file'
import { deletePersonalPiBindings } from './personal-pi-bindings-store'
import { isPersonalSharedSkillsMode } from './personal-shared-skills'
import { isRetiredDefaultSkill } from './config-paths'

export interface WorkspaceReorgPlan {
  version: 1
  /** slug is an alias; upstream derives the actual immutable slug from name. */
  workspaces?: Array<{ slug: string; name: string }>
  renameWorkspaces?: Array<{ slug: string; name: string }>
  sessions?: Array<{ id: string; to: string }>
  automations?: Array<{ id: string; to: string }>
  files?: Array<{ from: string; to: string }>
  removeEmptyDirs?: string[]
}

type JsonObject = Record<string, unknown>
type Index<K extends string, T> = { version: number } & Record<K, T[]> & JsonObject
interface Step {
  id: string
  kind: 'create-workspace' | 'rename-workspace' | 'session' | 'automation' | 'binding' | 'file' | 'remove-empty-dir'
  status: 'planned' | 'running' | 'completed' | 'skipped'
  from?: string
  to?: string
  subject?: string
}
export interface WorkspaceReorgResult {
  version: 1
  planHash: string
  mode: 'dry-run' | 'apply'
  status: 'planned' | 'running' | 'completed' | 'failed'
  backupDir?: string
  startedAt: number
  finishedAt?: number
  workspaces: Array<{ alias: string; workspace: AgentWorkspace; created: boolean }>
  steps: Step[]
  warnings: string[]
  /** Never contains index bodies, prompts, tokens or binding chat IDs. */
  error?: string
  backups?: Array<{ file: string; existed: boolean }>
}
export interface WorkspaceReorgOptions {
  configDir?: string
  apply?: boolean
  skipRunningCheck?: boolean
  /** Test seams. Production CLI does not expose these. */
  isRunning?: () => boolean
  now?: () => number
  beforeStep?: (step: Readonly<Step>) => void
  print?: (line: string) => void
}
export class WorkspaceReorgExecutionError extends Error {
  constructor(public readonly result: WorkspaceReorgResult) {
    super(result.error ?? '迁移中断；请检查执行日志')
  }
}

function object(value: unknown, where: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: 必须为对象`)
  return value as JsonObject
}
function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${where}: 必须为非空、无首尾空白或控制字符的字符串`)
  }
  return value
}
function keys(value: JsonObject, allowed: string[], where: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${where}: 含未知字段`)
}
function slug(value: unknown): string {
  const result = text(value, 'slug')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(result)) throw new Error('slug: 只允许小写字母、数字和连字符')
  return result
}
function component(value: unknown, where: string): string {
  const result = text(value, where)
  if (result === '.' || result === '..' || /[/\\:]/.test(result)) throw new Error(`${where}: 非法路径组件`)
  return result
}

/** Strict versioned schema: unknown keys and wrong element types fail closed. */
export function parseWorkspaceReorgPlan(input: unknown): WorkspaceReorgPlan {
  const raw = object(input, 'plan')
  keys(raw, ['version', 'workspaces', 'renameWorkspaces', 'sessions', 'automations', 'files', 'removeEmptyDirs'], 'plan')
  if (raw.version !== 1) throw new Error('plan.version 必须为 1')
  const result: WorkspaceReorgPlan = { version: 1 }
  for (const field of ['workspaces', 'renameWorkspaces', 'sessions', 'automations', 'files'] as const) {
    if (raw[field] === undefined) continue
    if (!Array.isArray(raw[field])) throw new Error(`${field}: 必须为数组`)
    const rows = raw[field].map((item, i) => {
      const row = object(item, `${field}[${i}]`)
      const fields = field === 'workspaces' || field === 'renameWorkspaces' ? ['slug', 'name']
        : field === 'files' ? ['from', 'to'] : ['id', 'to']
      keys(row, fields, field)
      const values = Object.fromEntries(fields.map(key => [key, text(row[key], `${field}.${key}`)]))
      if (fields.includes('slug')) slug(values.slug)
      return values
    })
    Object.assign(result, { [field]: rows })
  }
  if (raw.removeEmptyDirs !== undefined) {
    if (!Array.isArray(raw.removeEmptyDirs)) throw new Error('removeEmptyDirs: 必须为数组')
    result.removeEmptyDirs = raw.removeEmptyDirs.map(item => text(item, 'removeEmptyDirs'))
  }
  return result
}

export function resolveReorgId<T extends { id: string }>(items: T[], input: string, kind: string): T {
  const exact = items.find(item => item.id === input)
  if (exact) return exact
  if (input.length < 8) throw new Error(`${kind}: 非完整 ID 的前缀至少需要 8 位`)
  const candidates = items.filter(item => item.id.startsWith(input))
  if (candidates.length !== 1) throw new Error(`${kind}: ID 前缀匹配 ${candidates.length} 项，必须唯一`)
  return candidates[0]!
}

/** Conservative: any packaged Proma or Electron development main process blocks apply.
 * ps failure is an error, never interpreted as 'not running'. No process is signalled.
 */
export function isPromaRunning(): boolean {
  const commands = execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8', timeout: 10_000 })
  return commands.split('\n').some(command => /(?:^|[/\\])(?:Proma|Electron)(?:\.exe)?\s*$/i.test(command.trim()))
}

function maybeStat(path: string): ReturnType<typeof lstatSync> | undefined {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
function regular(path: string): boolean {
  const st = maybeStat(path)
  if (!st) return false
  if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) throw new Error(`不是独立普通文件: ${path}`)
  return true
}
function jsonSnapshot(path: string): { raw: string; value: unknown } {
  regular(path)
  try {
    const raw = readFileSync(path, 'utf8')
    return { raw, value: JSON.parse(raw) }
  } catch { throw new Error(`JSON 不可读或损坏: ${path}`) }
}
function json(path: string): unknown { return jsonSnapshot(path).value }
function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}
/** Reject all symlink path components (including dangling links), even internal aliases.
 * Nonexistent destinations are checked using their nearest existing real ancestor.
 */
function safePath(root: string, rel: string, allowRoot = false): string {
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(root) !== root) throw new Error(`根目录已改变或含符号链接: ${root}`)
  if (isAbsolute(rel) || rel.includes('\\') || rel.includes(':') || rel.includes('\0')) throw new Error(`非法相对路径: ${rel}`)
  const parts = rel.split('/')
  if ((!allowRoot && !rel) || parts.some(part => !part || part === '.' || part === '..')) throw new Error(`非法相对路径: ${rel}`)
  const target = resolve(root, rel)
  if (!inside(root, target)) throw new Error(`路径越界: ${rel}`)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const st = maybeStat(current)
    if (st?.isSymbolicLink()) throw new Error(`拒绝符号链接路径: ${rel}`)
    if (st && !inside(root, realpathSync(current))) throw new Error(`realpath 越界: ${rel}`)
    if (st && current !== target && !st.isDirectory()) throw new Error(`父路径不是目录: ${rel}`)
  }
  return target
}
interface InternalLinks { count: number; examples: string[] }
/** Resolve only relative link components inside the moving root. Never inspect an
 * absolute target or traverse above the root, even if '..' later re-enters it.
 * A relative chain through an absolute link cannot be guaranteed relocatable.
 */
function validateRelativeLink(treeRoot: string, link: string, target: string): void {
  const split = (value: string): string[] => value.split(sep === '\\' ? /[\\/]/ : '/')
  const base = relative(treeRoot, dirname(link))
  const stack = base ? split(base) : []
  const pending = split(target)
  let hops = 0
  while (pending.length) {
    const part = pending.shift()!
    if (!part || part === '.') continue
    if (part === '..') {
      if (!stack.length) throw new Error(`内部相对符号链接指向被移动树外，移动后可能失效或改变指向: ${link}`)
      stack.pop()
      continue
    }
    const candidate = join(treeRoot, ...stack, part)
    if (!inside(treeRoot, candidate)) throw new Error(`内部相对符号链接指向被移动树外，移动后可能失效或改变指向: ${link}`)
    let st: ReturnType<typeof lstatSync> | undefined
    try { st = lstatSync(candidate) } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new Error(`无法安全检查内部相对符号链接: ${link}`)
      }
    }
    if (st?.isSymbolicLink()) {
      if (++hops > 40) throw new Error(`内部相对符号链接循环或解析层数过多: ${link}`)
      const next = readlinkSync(candidate)
      if (isAbsolute(next)) throw new Error(`内部相对符号链接经绝对链接解析，无法保证移动后仍在树内: ${link}`)
      pending.unshift(...split(next))
    } else stack.push(part)
  }
}
/** rename moves link entries without dereferencing them. Only descendants may be
 * links; safePath still rejects a linked moving root and all parent components.
 */
function inspectMoveTree(treeRoot: string): InternalLinks {
  const links: InternalLinks = { count: 0, examples: [] }
  const visit = (path: string): void => {
    const st = maybeStat(path)
    if (!st) return
    if (st.isSymbolicLink()) {
      if (path === treeRoot) throw new Error(`被移动根不能是符号链接: ${path}`)
      const target = readlinkSync(path)
      if (!isAbsolute(target)) validateRelativeLink(treeRoot, path, target)
      links.count++
      if (links.examples.length < 3) links.examples.push(path)
      return // In particular, never recurse into a linked directory.
    }
    if (st.isDirectory()) for (const entry of readdirSync(path).sort()) visit(join(path, entry))
    else if (!st.isFile()) throw new Error(`不支持的文件类型: ${path}`)
  }
  visit(treeRoot)
  return links
}
function nearestExisting(path: string): string {
  while (!maybeStat(path)) path = dirname(path)
  return path
}
function validateMove(root: string, from: string, to: string, allowMissing = false): InternalLinks {
  const src = safePath(root, from)
  const dst = safePath(root, to)
  if (from === to || inside(src, dst) || inside(dst, src)) throw new Error(`移动路径相同或互为祖先: ${from} → ${to}`)
  const source = maybeStat(src)
  const target = maybeStat(dst)
  if (source && target) throw new Error(`目标已存在，拒绝覆盖: ${to}`)
  if (!source && !target && !allowMissing) throw new Error(`源与目标均不存在: ${from}`)
  const links = inspectMoveTree(source ? src : dst)
  if (source && statSync(src).dev !== statSync(nearestExisting(dirname(dst))).dev) throw new Error(`拒绝跨卷移动: ${from} → ${to}`)
  return links
}
function validateSessionMove(root: string, from: string, to: string): InternalLinks {
  const links = validateMove(root, from, to, true)
  for (const path of [from, to]) {
    const st = maybeStat(safePath(root, path))
    if (st && !st.isDirectory()) throw new Error(`会话工作台不是目录: ${path}`)
  }
  return links
}
function overlapping(a: string, b: string): boolean { return inside(a, b) || inside(b, a) }
function assertNoOverlap(paths: string[]): void {
  // Conservative across filesystems: reject case/Unicode-equivalent planned paths
  // before writes even when the destinations do not exist yet on default macOS APFS.
  const comparable = paths.map(path => path.normalize('NFC').toLowerCase())
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) {
    if (overlapping(comparable[i]!, comparable[j]!)) throw new Error(`移动路径重叠: ${paths[i]} / ${paths[j]}`)
  }
}

const RESERVED_SLUG = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/
function upstreamSlug(name: string, used: Set<string>, now: number): string {
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `workspace-${now}`
  if (RESERVED_SLUG.test(base)) base = `workspace-${base}`
  let candidate = base
  for (let count = 1; used.has(candidate); count++) candidate = `${base}-${count}`
  return candidate
}
const SKILL_BLOCKLIST = new Set(['.git', '.DS_Store', 'node_modules', 'dist', '.next', '.cache', '.turbo', '__pycache__'])
interface TemplateFile { from: string; to: string; directory: boolean }
function skillTemplate(config: string, workspaceRoot: string): TemplateFile[] {
  if (isPersonalSharedSkillsMode(config)) return []
  const source = safePath(config, 'default-skills')
  if (!maybeStat(source)) return []
  if (!statSync(source).isDirectory()) throw new Error('default-skills 不是目录')
  const result: TemplateFile[] = []
  const visit = (from: string, to: string): void => {
    if (SKILL_BLOCKLIST.has(from.split(sep).at(-1)!)) return
    const st = lstatSync(from)
    if (st.isSymbolicLink()) throw new Error('默认 Skills 含符号链接，不能安全离线初始化')
    if (!st.isDirectory() && !st.isFile()) throw new Error('默认 Skills 含不支持的文件类型')
    safePath(config, relative(config, to).split(sep).join('/'))
    const target = maybeStat(to)
    if (target && (target.isSymbolicLink() || target.isDirectory() !== st.isDirectory())) throw new Error('Skills 初始化目标冲突')
    if (target && st.isFile() && !readFileSync(from).equals(readFileSync(to))) throw new Error('Skills 初始化目标内容冲突')
    result.push({ from, to, directory: st.isDirectory() })
    if (st.isDirectory()) for (const child of readdirSync(from)) visit(join(from, child), join(to, child))
  }
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isDirectory() || isRetiredDefaultSkill(entry.name)) continue
    visit(join(source, entry.name), join(workspaceRoot, 'skills', entry.name))
  }
  return result
}

/** Exactly the upstream delegated tree, not every parent/root relation (forks stay put). */
export function collectReorgSessionTree(sessions: AgentSessionMeta[], id: string): Set<string> {
  const ids = new Set([id])
  let changed = true
  while (changed) {
    changed = false
    for (const session of sessions) {
      if (ids.has(session.id) || !session.sourceDelegationId) continue
      if ((session.parentSessionId && ids.has(session.parentSessionId)) || session.rootSessionId === id) {
        ids.add(session.id)
        changed = true
      }
    }
  }
  return ids
}
export function reorgSessionMetadata(session: AgentSessionMeta, workspaceId: string, now: number): AgentSessionMeta {
  return { ...session, workspaceId, confinedOrigin: undefined, sdkSessionId: undefined,
    piSessionFile: undefined, piEntryBindings: undefined, activeWorktree: undefined, updatedAt: now }
}

function readIndex<K extends string, T extends { id: string }>(config: string, file: string, key: K, minVersion: number, snapshots: Map<string, string>): Index<K, T> {
  const snapshot = jsonSnapshot(safePath(config, file))
  const data = object(snapshot.value, file)
  snapshots.set(file, snapshot.raw)
  if (!Number.isInteger(data.version) || (data.version as number) < minVersion || !Array.isArray(data[key])) {
    throw new Error(`${file}: 不支持的索引版本或结构；请先用当前应用完成正常升级`)
  }
  const ids = new Set<string>()
  for (const row of data[key]) {
    const item = object(row, file)
    const id = component(item.id, `${file}.id`)
    if (ids.has(id)) throw new Error(`${file}: 重复 ID`)
    ids.add(id)
  }
  return data as Index<K, T>
}

/** Preflight is read-only. In particular it does not use readJsonFileSafe (which can restore files).
 * A matching previous journal only authorizes resuming a partially initialized NEW directory.
 */
export function runWorkspaceReorg(input: unknown, options: WorkspaceReorgOptions = {}): WorkspaceReorgResult {
  const plan = parseWorkspaceReorgPlan(input)
  const now = options.now ?? Date.now
  const config = realpathSync(resolve(options.configDir ?? join(homedir(), '.proma')))
  if (!statSync(config).isDirectory()) throw new Error('config-dir 不是目录')
  const root = safePath(config, 'agent-workspaces')
  if (!maybeStat(root)?.isDirectory()) throw new Error('agent-workspaces 不存在或不是目录')
  // The parsed objects and expected bytes MUST come from the same read. A later
  // snapshot would otherwise authorize writing stale objects over a concurrent edit.
  const expected = new Map<string, string>()
  const workspaceIndex = readIndex<'workspaces', AgentWorkspace>(config, 'agent-workspaces.json', 'workspaces', 2, expected)
  const sessionIndex = readIndex<'sessions', AgentSessionMeta>(config, 'agent-sessions.json', 'sessions', 2, expected)
  // Do not run the Pi-only migration or touch version/lastSessionId (11-29 fix).
  const automationIndex = readIndex<'automations', Automation>(config, 'automations.json', 'automations', 3, expected)
  const planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  const backupRoot = safePath(config, 'backups')
  if (maybeStat(backupRoot) && !statSync(backupRoot).isDirectory()) throw new Error('backups 不是目录')
  const priorLogs: Array<{ result: WorkspaceReorgResult; modifiedAt: number }> = []
  if (maybeStat(backupRoot)) for (const entry of readdirSync(backupRoot).sort().reverse()) {
    if (!entry.startsWith('workspace-reorg-')) continue
    const path = safePath(config, `backups/${entry}/result.json`)
    if (!maybeStat(path)) continue
    const raw = object(json(path), 'previous result')
    if (raw.planHash === planHash && Array.isArray(raw.workspaces)) {
      priorLogs.push({ result: raw as unknown as WorkspaceReorgResult, modifiedAt: statSync(path).mtimeMs })
    }
  }
  const priorResults = priorLogs.sort((a, b) => b.modifiedAt - a.modifiedAt).map(log => log.result)
  const previous = priorResults[0]
  const result: WorkspaceReorgResult = { version: 1, planHash, mode: options.apply ? 'apply' : 'dry-run',
    status: 'planned', startedAt: now(), workspaces: [], steps: [], warnings: [] }
  const workspaces = workspaceIndex.workspaces
  const originalWorkspaceIds = new Set(workspaces.map(workspace => workspace.id))
  const usedSlugs = new Set<string>()
  for (const workspace of workspaces) {
    slug(workspace.slug)
    text(workspace.name, 'workspace.name')
    if (usedSlugs.has(workspace.slug)) throw new Error('工作区索引含重复 slug')
    usedSlugs.add(workspace.slug)
    safePath(root, workspace.slug)
  }
  const actions: Array<{ step: Step; execute: () => boolean | void }> = []
  let internalLinkCount = 0
  const internalLinkExamples: string[] = []
  const collectInternalLinks = (links: InternalLinks): void => {
    internalLinkCount += links.count
    for (const path of links.examples) if (internalLinkExamples.length < 3) internalLinkExamples.push(relative(root, path).split(sep).join('/'))
  }
  const mutableFiles = ['agent-sessions.json', 'agent-workspaces.json', 'automations.json']
  const guardJson = (file: string): string => {
    const path = safePath(config, file)
    regular(path)
    const tmp = safePath(config, `${file}.tmp`)
    regular(tmp)
    return path
  }
  for (const file of mutableFiles) guardJson(file)
  const writeIndex = (file: string, value: object): void => {
    const path = guardJson(file)
    if (readFileSync(path, 'utf8') !== expected.get(file)) throw new Error(`执行期间索引被外部修改，已停止: ${file}`)
    writeJsonFileAtomic(path, value, true)
    expected.set(file, readFileSync(path, 'utf8'))
  }
  const add = (step: Omit<Step, 'status' | 'id'>, execute: () => boolean | void): void => {
    const complete: Step = { ...step, id: `${actions.length + 1}`, status: 'planned' }
    result.steps.push(complete)
    actions.push({ step: complete, execute })
  }
  const aliases = new Map<string, AgentWorkspace>()
  const initializedPaths: Array<{ path: string; directory: boolean }> = []
  const comparablePath = (path: string): string => path.normalize('NFC').toLowerCase()
  const validateFutureDestination = (path: string, mustBeAbsent: boolean): void => {
    const candidate = comparablePath(path)
    for (const item of initializedPaths) {
      const initialized = comparablePath(item.path)
      if ((mustBeAbsent && inside(candidate, initialized)) || (!item.directory && inside(initialized, candidate))) {
        throw new Error(`路径与计划初始化的默认 Skills 冲突: ${relative(root, path)}`)
      }
    }
  }
  for (const declaration of plan.workspaces ?? []) {
    if (aliases.has(declaration.slug)) throw new Error(`重复工作区别名: ${declaration.slug}`)
    const mapping = previous?.workspaces.find(item => item.alias === declaration.slug)
    let workspace = workspaces.find(item => item.slug === declaration.slug)
      ?? workspaces.find(item => item.id === mapping?.workspace.id)
      ?? workspaces.find(item => item.name === declaration.name)
    let created = false
    if (!workspace) {
      const prior = previous?.status !== 'completed' && mapping?.created ? mapping.workspace : undefined
      if (prior && (prior.name !== declaration.name || !prior.id || !prior.slug)) throw new Error('恢复日志的工作区声明不匹配')
      if (prior) { slug(prior.slug); component(prior.id, '恢复工作区 ID') }
      const actualSlug = prior?.slug ?? upstreamSlug(declaration.name, usedSlugs, result.startedAt)
      if (usedSlugs.has(actualSlug)) throw new Error('恢复日志的工作区 slug 已被占用')
      const directory = safePath(root, actualSlug)
      const startedCreation = prior && priorResults.some(log => log.steps.some(step => step.kind === 'create-workspace'
        && step.subject === prior.id && step.to === actualSlug && (step.status === 'running' || step.status === 'completed')))
      if (maybeStat(directory) && !startedCreation) throw new Error(`未登记的工作区目录已存在且无已开始的创建日志，拒绝接管: ${actualSlug}`)
      if (maybeStat(directory) && !statSync(directory).isDirectory()) throw new Error('工作区路径不是目录')
      workspace = prior ?? { id: randomUUID(), name: declaration.name, slug: actualSlug, createdAt: result.startedAt, updatedAt: result.startedAt }
      if (workspaces.some(item => item.id === workspace!.id)) throw new Error('恢复工作区 ID 冲突')
      const localSkills = !isPersonalSharedSkillsMode(config)
      const template = skillTemplate(config, directory)
      if (localSkills) {
        const skills = safePath(root, `${actualSlug}/skills`)
        if (maybeStat(skills) && !statSync(skills).isDirectory()) throw new Error('新工作区 Skills 路径不是目录')
        initializedPaths.push({ path: skills, directory: true })
      }
      for (const item of template) initializedPaths.push({ path: item.to, directory: item.directory })
      workspaces.unshift(workspace)
      usedSlugs.add(actualSlug)
      created = true
      const targetWorkspace = workspace
      add({ kind: 'create-workspace', subject: workspace.id, to: actualSlug }, () => {
        safePath(root, actualSlug)
        if (localSkills === isPersonalSharedSkillsMode(config)) throw new Error('执行期间共享 Skills 模式发生变化')
        mkdirSync(directory, { recursive: true })
        if (localSkills) {
          // Upstream getters create both empty directories even without templates.
          mkdirSync(safePath(config, 'default-skills'), { recursive: true })
          mkdirSync(safePath(root, `${actualSlug}/skills`), { recursive: true })
        }
        // Revalidate template conflicts before resuming a partial create. Never overwrite a file.
        const currentTemplate = skillTemplate(config, directory)
        if (JSON.stringify(currentTemplate) !== JSON.stringify(template)) throw new Error('执行期间默认 Skills 模板发生变化')
        for (const item of currentTemplate) {
          safePath(root, relative(root, item.to).split(sep).join('/'))
          if (item.directory) mkdirSync(item.to, { recursive: true })
          else if (!existsSync(item.to)) {
            mkdirSync(dirname(item.to), { recursive: true })
            copyFileSync(item.from, item.to, 1 /* COPYFILE_EXCL */)
          }
        }
        // Only add this creation: other planned new workspaces must not be published early.
        const published = workspaces.filter(item => originalWorkspaceIds.has(item.id) || item.id === targetWorkspace.id)
        writeIndex('agent-workspaces.json', { ...workspaceIndex, workspaces: published })
        originalWorkspaceIds.add(targetWorkspace.id)
      })
    }
    aliases.set(declaration.slug, workspace)
    result.workspaces.push({ alias: declaration.slug, workspace: { ...workspace }, created })
  }
  const finalNames = new Map<string, string>()
  const resolveWorkspace = (reference: string): AgentWorkspace => {
    const candidates = new Map<string, AgentWorkspace>()
    if (aliases.has(reference)) candidates.set(aliases.get(reference)!.id, aliases.get(reference)!)
    for (const workspace of workspaces) if (workspace.id === reference || workspace.slug === reference || (finalNames.get(workspace.id) ?? workspace.name) === reference) candidates.set(workspace.id, workspace)
    if (candidates.size !== 1) throw new Error(`目标工作区不存在或有歧义: ${reference}`)
    return [...candidates.values()][0]!
  }
  for (const alias of aliases.keys()) resolveWorkspace(alias)
  const renameTargets = new Set<string>()
  for (const rename of plan.renameWorkspaces ?? []) {
    const workspace = resolveWorkspace(rename.slug)
    if (renameTargets.has(workspace.id)) throw new Error('同一工作区被多次改名')
    renameTargets.add(workspace.id)
    if (!originalWorkspaceIds.has(workspace.id)) throw new Error('新工作区不能在同一计划中再次改名；请直接使用所需 name')
    if (workspaces.some(other => other.id !== workspace.id && (finalNames.get(other.id) ?? other.name) === rename.name)) throw new Error(`工作区名称已存在: ${rename.name}`)
    const oldName = workspace.name
    // Make final names available without publishing the rename during a creation step.
    finalNames.set(workspace.id, rename.name)
    add({ kind: 'rename-workspace', subject: workspace.id, from: oldName, to: rename.name }, () => {
      if (oldName === rename.name) return false
      workspace.name = rename.name
      workspace.updatedAt = now()
      writeIndex('agent-workspaces.json', workspaceIndex)
    })
  }
  for (const entry of result.workspaces) entry.workspace = { ...workspaces.find(item => item.id === entry.workspace.id)!, name: finalNames.get(entry.workspace.id) ?? entry.workspace.name }
  const assigned = new Map<string, AgentWorkspace>()
  const assign = (session: AgentSessionMeta, workspace: AgentWorkspace): void => {
    for (const id of collectReorgSessionTree(sessionIndex.sessions, session.id)) {
      const old = assigned.get(id)
      if (old && old.id !== workspace.id) throw new Error(`同一会话被分到不同工作区: ${id}`)
      assigned.set(id, workspace)
    }
  }
  for (const request of plan.sessions ?? []) assign(resolveReorgId(sessionIndex.sessions, request.id, 'session'), resolveWorkspace(request.to))
  const automationAssignments = new Map<string, AgentWorkspace>()
  for (const request of plan.automations ?? []) {
    const automation = resolveReorgId(automationIndex.automations, request.id, 'automation')
    const target = resolveWorkspace(request.to)
    if (automationAssignments.has(automation.id) && automationAssignments.get(automation.id)!.id !== target.id) throw new Error('同一定时任务被分到不同工作区')
    automationAssignments.set(automation.id, target)
    const historyIds = new Set((automation.runHistory ?? []).map(run => run.sessionId))
    if (automation.lastSessionId) historyIds.add(automation.lastSessionId)
    for (const session of sessionIndex.sessions) {
      if (session.sourceAutomationId === automation.id || historyIds.has(session.id)) {
        if (session.sourceAutomationId && session.sourceAutomationId !== automation.id) throw new Error('定时任务历史会话的 sourceAutomationId 冲突')
        assign(session, target)
      }
    }
    if (automation.lastSessionId && !sessionIndex.sessions.some(session => session.id === automation.lastSessionId)) result.warnings.push(`任务 ${automation.id} 的 lastSessionId 不存在；保留指针，下次运行由调度器新建会话`)
  }
  const movePaths: string[] = []
  const workbenchPaths = sessionIndex.sessions.flatMap(session => {
    component(session.id, 'session.id')
    const workspace = workspaces.find(item => item.id === session.workspaceId)
    return workspace ? [join(root, workspace.slug, session.id)] : []
  })
  let sessionUpdateTime: number | undefined
  for (let i = 0; i < sessionIndex.sessions.length; i++) {
    const session = sessionIndex.sessions[i]!
    const target = assigned.get(session.id)
    if (!target || target.id === session.workspaceId) continue
    const source = workspaces.find(item => item.id === session.workspaceId)
    if (session.workspaceId && !source) throw new Error(`会话原工作区不存在: ${session.id}`)
    const from = source ? `${source.slug}/${session.id}` : undefined
    const to = `${target.slug}/${session.id}`
    validateFutureDestination(join(root, to), true)
    const resumable = priorResults.some(prior => prior.steps.some(step => step.kind === 'session' && step.subject === session.id
      && step.from === from && step.to === to && (step.status === 'running' || step.status === 'completed')))
    if (from) {
      collectInternalLinks(validateSessionMove(root, from, to))
      if (!maybeStat(join(root, from)) && maybeStat(join(root, to)) && !resumable) {
        throw new Error(`目标工作台存在但没有对应迁移日志，拒绝接管: ${to}`)
      }
      movePaths.push(join(root, from))
    }
    else {
      const existing = maybeStat(safePath(root, to))
      if (existing && (!existing.isDirectory() || !resumable)) throw new Error(`目标工作台已存在且不可恢复: ${to}`)
    }
    movePaths.push(join(root, to))
    const position = i
    add({ kind: 'session', subject: session.id, from, to }, () => {
      if (from) {
        validateSessionMove(root, from, to)
        const src = safePath(root, from)
        const dst = safePath(root, to)
        if (!maybeStat(src) && maybeStat(dst) && !resumable) throw new Error(`没有恢复日志，拒绝接管目标工作台: ${to}`)
        mkdirSync(dirname(dst), { recursive: true })
        if (maybeStat(src)) renameSync(src, dst) // Never cross-device copy/delete.
      } else {
        const existing = maybeStat(safePath(root, to))
        if (existing && (!existing.isDirectory() || !resumable)) throw new Error(`目标工作台已存在且不可恢复: ${to}`)
      }
      mkdirSync(safePath(root, to), { recursive: true })
      sessionUpdateTime ??= now()
      sessionIndex.sessions[position] = reorgSessionMetadata(session, target.id, sessionUpdateTime)
      writeIndex('agent-sessions.json', sessionIndex)
      deletePersonalPiBindings(session.id, safePath(config, 'agent-sessions'))
    })
  }
  for (const [id, target] of automationAssignments) {
    const automation = automationIndex.automations.find(item => item.id === id)!
    add({ kind: 'automation', subject: id, to: target.slug }, () => {
      if (automation.workspaceId === target.id) return false
      automation.workspaceId = target.id
      automation.updatedAt = now()
      writeIndex('automations.json', automationIndex)
    })
  }
  // Sync every affected session, including children and already-moved sessions after interruption.
  // Unlike the IPC, no live bridge exists offline; update persisted arrays without network calls.
  for (const file of readdirSync(config).filter(name => /^feishu-bindings(?:-.+)?\.json$/.test(name))) {
    const snapshot = jsonSnapshot(guardJson(file))
    const bindings = snapshot.value
    if (!Array.isArray(bindings)) throw new Error(`飞书 binding 文件必须为数组: ${file}`)
    let changed = false
    const updated = bindings.map(binding => {
      const row = object(binding, file)
      if (typeof row.sessionId !== 'string') throw new Error(`飞书 binding 缺 sessionId: ${file}`)
      const target = assigned.get(row.sessionId)
      if (!target || row.workspaceId === target.id) return row
      changed = true
      return { ...row, workspaceId: target.id }
    })
    if (!changed) continue
    mutableFiles.push(file)
    expected.set(file, snapshot.raw)
    add({ kind: 'binding', subject: file }, () => writeIndex(file, updated))
  }
  const resolveFile = (path: string): string => {
    // Validate original spelling before alias expansion (no normalization of '..').
    safePath(root, path)
    const [reference, ...rest] = path.split('/')
    if (rest.length === 0) throw new Error('文件操作不能移动/删除整个工作区目录')
    const workspace = resolveWorkspace(reference!)
    const canonical = `${workspace.slug}/${rest.join('/')}`
    safePath(root, canonical)
    if (workbenchPaths.some(workbench => overlapping(comparablePath(workbench), comparablePath(join(root, canonical))))) throw new Error('files/removeEmptyDirs 不能操作索引中的会话工作台；请使用 sessions')
    return canonical
  }
  for (const file of plan.files ?? []) {
    const from = resolveFile(file.from)
    const to = resolveFile(file.to)
    // A currently missing source is not an idempotent completion if creation
    // will materialize that source later in this very plan.
    validateFutureDestination(join(root, from), true)
    validateFutureDestination(join(root, to), true)
    collectInternalLinks(validateMove(root, from, to))
    movePaths.push(join(root, from), join(root, to))
    add({ kind: 'file', from, to }, () => {
      validateMove(root, from, to)
      const src = safePath(root, from)
      const dst = safePath(root, to)
      if (!maybeStat(src)) return false
      mkdirSync(dirname(dst), { recursive: true })
      // Recheck after creating parents; no writer is allowed while this tool runs.
      validateMove(root, from, to)
      renameSync(src, dst)
    })
  }
  assertNoOverlap(movePaths)
  const removals = new Set<string>()
  for (const path of plan.removeEmptyDirs ?? []) {
    const canonical = resolveFile(path)
    if (removals.has(canonical)) throw new Error('重复空目录删除项')
    removals.add(canonical)
    const target = safePath(root, canonical)
    validateFutureDestination(target, false)
    if (maybeStat(target) && !statSync(target).isDirectory()) throw new Error(`待清理路径不是目录: ${canonical}`)
    if (maybeStat(target)) {
      const ds = join(target, '.DS_Store')
      if (maybeStat(ds)) regular(ds)
    }
    if (result.steps.some(step => (step.kind === 'file' || step.kind === 'session') && step.to && inside(comparablePath(target), comparablePath(join(root, step.to))))) throw new Error('空目录删除路径包含迁移目标')
    add({ kind: 'remove-empty-dir', from: canonical }, () => {
      safePath(root, canonical)
      if (!maybeStat(target)) return false
      const entries = readdirSync(target)
      if (entries.some(entry => entry !== '.DS_Store')) {
        result.warnings.push(`非空目录，已跳过: ${canonical}`)
        return false
      }
      if (entries.includes('.DS_Store')) {
        regular(join(target, '.DS_Store'))
        const saved = join(result.backupDir!, 'removed-dir-metadata', canonical, '.DS_Store')
        mkdirSync(dirname(saved), { recursive: true, mode: 0o700 })
        copyFileSync(join(target, '.DS_Store'), saved, 1)
        unlinkSync(join(target, '.DS_Store'))
      }
      rmdirSync(target) // Never recursive; concurrent contents cause a safe failure.
    })
  }
  // Finish preflight against the exact parsed snapshots, including binding arrays.
  for (const [file, raw] of expected) {
    if (readFileSync(guardJson(file), 'utf8') !== raw) throw new Error(`预检期间索引被外部修改，已拒绝写入: ${file}`)
  }
  if (internalLinkCount) result.warnings.push(`操作目录树内部含 ${internalLinkCount} 个符号链接；rename 不解引用。链接路径示例（最多 3 个，不含目标）: ${JSON.stringify(internalLinkExamples)}`)
  const print = options.print ?? (() => {})
  for (const mapping of result.workspaces) print(`工作区 ${mapping.alias} → ${mapping.workspace.slug} (${mapping.workspace.name})${mapping.created ? ' [创建]' : ' [复用]'}`)
  for (const step of result.steps) print(`[${step.id}] ${step.kind}: ${step.subject ?? ''}${step.from ? ` ${step.from}` : ''}${step.to ? ` → ${step.to}` : ''}`)
  if (!options.apply) return result
  const productionPath = resolve(homedir(), '.proma')
  if (options.skipRunningCheck && config === (existsSync(productionPath) ? realpathSync(productionPath) : productionPath)) throw new Error('真实 ~/.proma 禁止 --skip-running-check')
  const checkRunning = (): void => {
    if (!options.skipRunningCheck && (options.isRunning ?? isPromaRunning)()) throw new Error('Proma / Electron 正在运行；请退出应用后再执行，工具不会结束任何进程')
    for (const name of ['SingletonLock', 'SingletonSocket']) if (maybeStat(join(config, name))) throw new Error(`检测到应用单实例锁 ${name}；请先确认应用已退出，勿直接删除锁`)
  }
  checkRunning()
  const lock = safePath(config, '.workspace-reorg.lock')
  const descriptor = openSync(lock, 'wx', 0o600)
  let logPath: string | undefined
  try {
    writeFileSync(descriptor, `${process.pid}\n`)
    checkRunning()
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    result.backupDir = mkdtempSync(join(backupRoot, `workspace-reorg-${new Date(result.startedAt).toISOString().replace(/[:.]/g, '-')}-`))
    chmodSync(result.backupDir, 0o700)
    result.backups = []
    logPath = join(result.backupDir, 'result.json')
    const saveLog = (): void => { writeJsonFileAtomic(logPath!, result, true); chmodSync(logPath!, 0o600) }
    result.status = 'running'
    saveLog()
    for (const file of mutableFiles) {
      const path = guardJson(file)
      if (readFileSync(path, 'utf8') !== expected.get(file)) throw new Error(`备份前索引被外部修改: ${file}`)
      const backup = join(result.backupDir, file)
      copyFileSync(path, backup, 1)
      chmodSync(backup, 0o600)
      result.backups.push({ file, existed: true })
    }
    saveLog()
    for (const action of actions) {
      checkRunning()
      // Check all protected indexes before each step, not just the one being written.
      for (const [file, raw] of expected) if (readFileSync(guardJson(file), 'utf8') !== raw) throw new Error(`执行期间索引被外部修改: ${file}`)
      action.step.status = 'running'
      saveLog() // Write-ahead intent records rename/index gaps for manual recovery.
      options.beforeStep?.(action.step)
      const performed = action.execute()
      action.step.status = performed === false ? 'skipped' : 'completed'
      saveLog()
    }
    result.status = 'completed'
    result.finishedAt = now()
    saveLog()
    print(`完成；备份与执行日志: ${result.backupDir}`)
    return result
  } catch (error) {
    result.status = 'failed'
    result.finishedAt = now()
    result.error = error instanceof Error ? error.message : '未知执行错误'
    if (logPath) { try { writeJsonFileAtomic(logPath, result, true); chmodSync(logPath, 0o600) } catch { /* Preserve existing write-ahead log if log disk is full. */ } }
    throw new WorkspaceReorgExecutionError(result)
  } finally {
    closeSync(descriptor)
    unlinkSync(lock)
  }
}
