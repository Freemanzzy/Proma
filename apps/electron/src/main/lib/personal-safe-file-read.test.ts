import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDirectoryReadError, isSpecialFileStat, NotRegularFileError, readRegularBinaryBase64Sync, readRegularFile, readRegularFileSync } from './personal-safe-file-read'
const roots: string[] = []
const makeRoot = () => { const root = mkdtempSync(join(tmpdir(), 'proma-safe-read-')); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function run(mode: string, path: string) {
  const start = performance.now()
  const result = spawnSync(process.execPath, [join(import.meta.dir, 'test-fixtures/personal-safe-file-read-child.ts'), mode, path], { timeout: 1000, encoding: 'utf8', env: { ...process.env, PROMA_DEV: '1', PROMA_DEV_DATA_DIR_NAME: '.proma-dev-fixture' } })
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.signal, result.stderr).toBeNull()
  expect(result.stderr).not.toContain('[file-preview]')
  expect(result.status, result.stderr).toBe(0)
  expect(performance.now() - start).toBeLessThan(1000)
  return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
}
function expectSpecial(mode: string, path: string) {
  expect(run(mode, path)).toEqual({ ok: false, code: 'ERR_NOT_REGULAR_FILE', message: '不是普通文件，无法读取' })
}
describe('personal regular-file readers', () => {
  test('regular files and symlinks preserve text/binary content and size limits', async () => {
    const root = makeRoot(); const file = join(root, 'regular.txt'); const link = join(root, 'link.txt')
    writeFileSync(file, 'hello\n世界'); symlinkSync(file, link)
    expect(readRegularFileSync(file)).toEqual(Buffer.from('hello\n世界'))
    expect(readRegularFileSync(link, 'utf8')).toBe('hello\n世界')
    expect(await readRegularFile(link, 'utf8')).toBe('hello\n世界')
    expect(await readRegularFile(file)).toEqual(Buffer.from('hello\n世界'))
    expect(readRegularBinaryBase64Sync(file, 100)).toBe(Buffer.from('hello\n世界').toString('base64'))
    expect(readRegularBinaryBase64Sync(file, 1)).toBeNull()
    expect(run('stream', file)).toEqual({ ok: true, value: 'hello\n世界' })
  })
  for (const mode of ['sync', 'async', 'stream', 'binary', 'copy']) {
    test(`${mode}: FIFO and symlink-to-FIFO reject within one second`, () => {
      const root = makeRoot(); const pipe = join(root, 'pipe.txt'); const link = join(root, 'linked.txt')
      execFileSync('mkfifo', [pipe]); symlinkSync(pipe, link)
      expectSpecial(mode, pipe); expectSpecial(mode, link)
    })
    test(`${mode}: directory and missing path return precise errors`, () => {
      const root = makeRoot(); expectSpecial(mode, root)
      expect(run(mode, join(root, 'missing')).code).toBe('ENOENT')
    })
  }
  test('Unix socket rejects without trying to open it', async () => {
    const root = makeRoot(); const socket = join(root, 'socket'); const server = createServer()
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
    try { expectSpecial('sync', socket); expectSpecial('async', socket) }
    finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  test('exclusive migration copy preserves bytes and permissions; never opens a FIFO destination', () => {
    const root = makeRoot(); const file = join(root, 'copy.txt'); writeFileSync(file, 'copy content'); chmodSync(file, 0o640)
    expect(run('copy', file)).toEqual({ ok: true, value: 'copied' })
    expect(readFileSync(file + '.copy', 'utf8')).toBe('copy content')
    expect(statSync(file + '.copy').mode & 0o777).toBe(0o640)
    rmSync(file + '.copy'); execFileSync('mkfifo', [file + '.copy'])
    expect(run('copy', file).code).toBe('EEXIST')
  })
  for (const mode of ['race-sync', 'race-async']) test(`${mode}: final fd validation closes stat/open FIFO swap`, () => {
    const file = join(makeRoot(), 'swap.txt'); writeFileSync(file, 'regular before stat')
    expectSpecial(mode, file)
  })
  for (const mode of ['preview', 'diff', 'diff-git', 'untracked', 'document', 'attachment', 'binary']) {
    test(`regression ${mode}: special user file never blocks (old reader hung)`, () => {
      const root = makeRoot(); const pipe = join(root, 'test.txt'); execFileSync('mkfifo', [pipe])
      if (mode === 'diff-git') execFileSync('git', ['init', '-q'], { cwd: root })
      expectSpecial(mode, pipe)
    })
  }
  for (const mode of ['preview', 'pdf', 'office', 'diff', 'diff-git', 'untracked']) {
    test(`regression ${mode}: directory and symlink-to-directory retain null/empty semantics`, () => {
      const root = makeRoot(); const dir = join(root, 'directory.docx'); const link = join(root, 'linked.pdf')
      mkdirSync(dir); symlinkSync(dir, link)
      if (mode === 'diff-git') execFileSync('git', ['init', '-q'], { cwd: root })
      const value = mode.startsWith('diff') ? { oldContent: '', newContent: '' } : mode === 'untracked' ? '' : null
      expect(run(mode, dir)).toEqual({ ok: true, value })
      expect(run(mode, link)).toEqual({ ok: true, value })
    })
  }
  for (const mode of ['pdf', 'office']) test(`regression ${mode}: FIFO never reaches path-reopening preview parser`, () => {
    const pipe = join(makeRoot(), mode === 'pdf' ? 'test.pdf' : 'test.docx')
    execFileSync('mkfifo', [pipe]); expectSpecial(mode, pipe)
  })
  test('preview stat/read directory replacement returns null without logging', () => {
    const file = join(makeRoot(), 'swap.txt'); writeFileSync(file, 'before replacement')
    expect(run('race-directory-preview', file)).toEqual({ ok: true, value: null })
  })
  test('directory classification does not weaken the low-level regular-file reader', () => {
    const root = makeRoot(); const st = statSync(root)
    expect(isSpecialFileStat(st)).toBe(false)
    expect(isDirectoryReadError(new NotRegularFileError(st))).toBe(true)
    expect(isDirectoryReadError(new NotRegularFileError())).toBe(false)
    expect(isDirectoryReadError({ code: 'EISDIR' })).toBe(false)
    const pipe = join(root, 'test.pipe'); execFileSync('mkfifo', [pipe])
    expect(isSpecialFileStat(statSync(pipe))).toBe(true)
    expect(isDirectoryReadError(new NotRegularFileError(statSync(pipe)))).toBe(false)
  })
  test('preview and diff regular text behavior is unchanged', () => {
    const file = join(makeRoot(), 'regular.txt'); writeFileSync(file, 'hello\nworld')
    expect(run('preview', file).value.content).toBe('hello\nworld')
    expect(run('diff', file).value).toEqual({ oldContent: '', newContent: 'hello\nworld' })
    expect(run('untracked', file).value).toBe('hello\nworld')
  })
  test('binary IPC retains authorization in ipc.ts and delegates only its payload read', () => {
    const source = readFileSync(join(import.meta.dir, '../ipc.ts'), 'utf8')
    const handler = source.slice(source.indexOf("    'file:read-binary-base64'"), source.indexOf('// 重命名文件/目录'))
    expect(handler).toContain('!isPathAllowed(resolved, restrictedOptions)')
    expect(handler).toContain('Math.min(requestedMaxSize, MAX_ATTACHMENT_SIZE)')
    expect(handler).toContain('readRegularBinaryBase64Sync(resolved, effectiveMaxSize)')
    expect(handler).not.toContain('readFileSync(')
  })
})
