import { execFile } from 'node:child_process'
import { constants, closeSync, fstatSync, readFileSync } from 'node:fs'
import { access, mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openRegularFileSync, openRegularFile } from './personal-safe-file-read'
import { isT3Thread, validT3ThreadId, type T3Query, type T3WatchState } from './personal-t3-watch'

export function readT3WatchEnabled(path: string): boolean {
  let fd: number | undefined
  try {
    fd = openRegularFileSync(path)
    if (fstatSync(fd).size > 256 * 1024) return false
    const settings = JSON.parse(readFileSync(fd, 'utf8'))
    return !!settings && typeof settings === 'object' && !Array.isArray(settings) && settings.t3Watch !== false
  } catch (error) {
    // No fallback/repair writes: absence enables, corrupt settings fail closed.
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  } finally { if (fd !== undefined) closeSync(fd) }
}
export function isT3WorkspaceAllowed(workspace: { externalAccess?: string } | undefined): boolean {
  return !!workspace && (workspace.externalAccess === undefined || workspace.externalAccess === 'read-write')
}
export async function resolveT3Executable(path = process.env.PATH ?? '', home = homedir()): Promise<string> {
  const filename = process.platform === 'win32' ? 't3.exe' : 't3'
  const directories = [...path.split(delimiter).filter(isAbsolute), join(home, '.local', 'bin')]
  for (const directory of [...new Set(directories)]) {
    const candidate = join(directory, filename)
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate } catch { /* try next absolute path */ }
  }
  throw new Error('未找到 t3 可执行文件。')
}
export type T3Runner = (executable: string, args: string[], options: { timeout: number; maxBuffer: number; encoding: 'utf8' }) => Promise<{ stdout: string; stderr: string }>
export const execT3: T3Runner = (executable, args, options) => new Promise((resolve, reject) => {
  execFile(executable, args, options, (error, stdout, stderr) => {
    if (error) { reject(Object.assign(error, { stderr })); return }
    resolve({ stdout, stderr })
  })
})
function missingText(text: unknown, id: string): boolean {
  return typeof text === 'string' && (text.trim().startsWith(`Thread ${id} is no longer available.`) || text.trim() === `Thread ${id} not found`)
}
export async function queryT3Thread(id: string, options: { runner?: T3Runner; resolve?: () => Promise<string> } = {}): Promise<T3Query> {
  if (!validT3ThreadId(id)) throw new Error('无效 T3 线程 ID。')
  const binary = await (options.resolve ?? resolveT3Executable)()
  let stdout: string
  try {
    stdout = (await (options.runner ?? execT3)(binary, ['thread', 'show', id, '--json'], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' })).stdout
  } catch (error) {
    // Only a definitive CLI missing-thread response removes a watch; outages/timeouts never do.
    const e = error as { code?: unknown; killed?: boolean; stderr?: string }
    if (!e.killed && typeof e.code === 'number' && missingText(e.stderr, id)) return { kind: 'missing' }
    throw new Error('T3 查询失败（服务未就绪、超时或输出超限）。')
  }
  const data = JSON.parse(stdout) as { thread?: unknown; error?: unknown }
  if (!data.thread && missingText(data.error, id)) return { kind: 'missing' }
  if (data.error || !isT3Thread(data.thread, id)) throw new Error('T3 返回格式无效。')
  // Persist only the status projection, never the (potentially large/private) messages array.
  const t = data.thread
  return { kind: 'thread', thread: {
    threadId: t.threadId, title: t.title.slice(0, 500), status: t.status.slice(0, 80), activeRunId: t.activeRunId,
    runCount: t.runCount, pendingRequestCount: t.pendingRequestCount,
    ...(t.pendingQuestionRequestIds?.length ? { pendingQuestionRequestIds: t.pendingQuestionRequestIds } : {}),
    archived: t.archived, branch: t.branch?.slice(0, 500), worktreePath: t.worktreePath?.slice(0, 2000),
  } }
}
export function createT3WatchStorage(path: string) {
  return {
    async load(): Promise<unknown> {
      let handle
      try {
        handle = await openRegularFile(path)
        if ((await handle.stat()).size > 4 * 1024 * 1024) throw new Error('T3 监视记录过大。')
        return JSON.parse(await handle.readFile('utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      } finally { await handle?.close() }
    },
    async save(state: T3WatchState): Promise<void> {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temp = join(dirname(path), `.t3-watch-${randomUUID()}.tmp`)
      try {
        const handle = await open(temp, 'wx', 0o600)
        try { await handle.writeFile(JSON.stringify(state, null, 2)); await handle.sync() } finally { await handle.close() }
        await rename(temp, path)
      } finally { await unlink(temp).catch(() => {}) }
    },
  }
}
