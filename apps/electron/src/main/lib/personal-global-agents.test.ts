import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PromaProjectInstructionFile } from './adapters/pi-resource-loader-overrides'
import { createPromaProjectInstructionFilesOverride } from './adapters/pi-resource-loader-overrides'
import {
  GLOBAL_AGENTS_FILENAME,
  MAX_GLOBAL_AGENTS_BYTES,
  getPersonalGlobalAgentsPath,
  getPersonalGlobalAgentsSummary,
  isPersonalGlobalAgentsWorkspaceAllowed,
  prependPersonalGlobalAgentsFile,
  readPersonalGlobalAgentsDocument,
  readPersonalGlobalAgentsFile,
  writePersonalGlobalAgentsDocument,
} from './personal-global-agents'

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-global-agents-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function configDir(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function globalPath(dir: string): string {
  return join(dir, GLOBAL_AGENTS_FILENAME)
}

function warnSpy() {
  return spyOn(console, 'warn').mockImplementation(() => {})
}

const baseFiles = (): PromaProjectInstructionFile[] => [
  { path: '/workspace/AGENTS.md', content: 'workspace rules' },
  { path: '/project/AGENTS.md', content: 'project rules' },
]

test('missing GLOBAL_AGENTS.md returns undefined without warning and preserves files', () => {
  const dir = configDir('missing')
  const files = baseFiles()
  const warn = warnSpy()
  try {
    expect(readPersonalGlobalAgentsFile(dir)).toBeUndefined()
    expect(prependPersonalGlobalAgentsFile(files, { configDir: dir })).toBe(files)
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

test('valid UTF-8 Markdown is prepended without mutating the input array', () => {
  const dir = configDir('normal')
  const files = baseFiles()
  writeFileSync(globalPath(dir), '# Global rules\n')
  const result = prependPersonalGlobalAgentsFile(files, { configDir: dir })
  expect(result.map(({ path }) => path)).toEqual([
    getPersonalGlobalAgentsPath(dir), '/workspace/AGENTS.md', '/project/AGENTS.md',
  ])
  expect(result[0]?.content).toBe('# Global rules\n')
  expect(files).toEqual(baseFiles())
  expect(result).not.toBe(files)
})

test('valid global rules are injected even when workspace and project files are absent', () => {
  const dir = configDir('empty-input')
  writeFileSync(globalPath(dir), 'Global only')
  expect(prependPersonalGlobalAgentsFile([], { configDir: dir })).toEqual([
    { path: getPersonalGlobalAgentsPath(dir), content: 'Global only' },
  ])
})

test('confined mode never reads or injects GLOBAL_AGENTS.md', () => {
  const validDir = configDir('confined-valid')
  writeFileSync(globalPath(validDir), '# Secret global rules\n')
  const invalidDir = configDir('confined-dir')
  mkdirSync(globalPath(invalidDir))
  const files = baseFiles()
  const warn = warnSpy()
  try {
    expect(prependPersonalGlobalAgentsFile(files, { confined: true, configDir: validDir })).toBe(files)
    expect(prependPersonalGlobalAgentsFile(files, { confined: true, configDir: invalidDir })).toBe(files)
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

test('empty and whitespace-only files are skipped silently', () => {
  for (const [name, content] of [['empty', ''], ['whitespace', '   \n\t\n']] as const) {
    const dir = configDir(name)
    writeFileSync(globalPath(dir), content)
    const warn = warnSpy()
    try {
      expect(readPersonalGlobalAgentsFile(dir)).toBeUndefined()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  }
})

test('accepts exactly 64 KiB and skips files over the limit with a warning', () => {
  const acceptedDir = configDir('exact-limit')
  const accepted = Buffer.alloc(MAX_GLOBAL_AGENTS_BYTES, 0x61)
  writeFileSync(globalPath(acceptedDir), accepted)
  expect(readPersonalGlobalAgentsFile(acceptedDir)?.content).toHaveLength(MAX_GLOBAL_AGENTS_BYTES)

  const oversizedDir = configDir('over-limit')
  writeFileSync(globalPath(oversizedDir), Buffer.alloc(MAX_GLOBAL_AGENTS_BYTES + 1, 0x61))
  const warn = warnSpy()
  try {
    expect(readPersonalGlobalAgentsFile(oversizedDir)).toBeUndefined()
    expect(warn).toHaveBeenCalledWith('[全局指令] GLOBAL_AGENTS.md 超过 64 KB 上限，已跳过本轮注入')
  } finally {
    warn.mockRestore()
  }
})

test('skips content containing a NUL byte with a warning', () => {
  const dir = configDir('nul')
  writeFileSync(globalPath(dir), Buffer.from([0x23, 0x00, 0x61]))
  const warn = warnSpy()
  try {
    expect(readPersonalGlobalAgentsFile(dir)).toBeUndefined()
    expect(warn).toHaveBeenCalledWith('[全局指令] GLOBAL_AGENTS.md 包含二进制内容，已跳过本轮注入')
  } finally {
    warn.mockRestore()
  }
})

test('follows a symlink to a regular file and safely skips a symlink to a directory', () => {
  const targetDir = configDir('symlink-target')
  const linkDir = configDir('symlink')
  writeFileSync(join(targetDir, 'rules.md'), 'linked rules')
  symlinkSync(join(targetDir, 'rules.md'), globalPath(linkDir))
  expect(readPersonalGlobalAgentsFile(linkDir)?.content).toBe('linked rules')

  const directoryLinkDir = configDir('directory-link')
  const directoryTarget = join(directoryLinkDir, 'target')
  mkdirSync(directoryTarget)
  symlinkSync(directoryTarget, globalPath(directoryLinkDir))
  const warn = warnSpy()
  try {
    expect(readPersonalGlobalAgentsFile(directoryLinkDir)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
  }
})

test('skips a FIFO without blocking on POSIX systems', () => {
  if (process.platform === 'win32') return
  const dir = configDir('fifo')
  const fifo = globalPath(dir)
  execFileSync('mkfifo', [fifo])
  const warn = warnSpy()
  try {
    expect(readPersonalGlobalAgentsFile(dir)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
  }
})

test('combines with the Pi project instruction override using the exact agentsFiles shape', () => {
  const dir = configDir('override')
  writeFileSync(globalPath(dir), 'global')
  const files = prependPersonalGlobalAgentsFile(baseFiles(), { configDir: dir })
  const override = createPromaProjectInstructionFilesOverride(files)
  expect(override()).toEqual({ agentsFiles: [
    { path: getPersonalGlobalAgentsPath(dir), content: 'global' },
    { path: '/workspace/AGENTS.md', content: 'workspace rules' },
    { path: '/project/AGENTS.md', content: 'project rules' },
  ] })
})

test('workspace access helper allows non-confined workspaces and blocks confined or missing workspaces', () => {
  expect(isPersonalGlobalAgentsWorkspaceAllowed(undefined)).toBe(false)
  expect(isPersonalGlobalAgentsWorkspaceAllowed({ externalAccess: 'confined' })).toBe(false)
  expect(isPersonalGlobalAgentsWorkspaceAllowed({})).toBe(true)
  expect(isPersonalGlobalAgentsWorkspaceAllowed({ externalAccess: 'read-write' })).toBe(true)
  expect(isPersonalGlobalAgentsWorkspaceAllowed({ externalAccess: 'read-only' })).toBe(true)
})

test('summary and document reader handle missing, valid, empty, oversized, binary, directory, and FIFO paths', () => {
  const missingDir = configDir('doc-missing')
  expect(getPersonalGlobalAgentsSummary(missingDir)).toEqual({
    exists: false,
    path: getPersonalGlobalAgentsPath(missingDir),
    size: 0,
  })
  expect(readPersonalGlobalAgentsDocument(missingDir)).toEqual({
    relativePath: GLOBAL_AGENTS_FILENAME,
    isText: true,
    size: 0,
    content: '',
  })

  const emptyDir = configDir('doc-empty')
  writeFileSync(globalPath(emptyDir), '')
  expect(getPersonalGlobalAgentsSummary(emptyDir).exists).toBe(true)
  expect(readPersonalGlobalAgentsDocument(emptyDir)).toEqual({
    relativePath: GLOBAL_AGENTS_FILENAME,
    isText: true,
    size: 0,
    content: '',
  })

  const validDir = configDir('doc-valid')
  writeFileSync(globalPath(validDir), '# 全局工作原则\n')
  const summary = getPersonalGlobalAgentsSummary(validDir)
  expect(summary.exists).toBe(true)
  expect(summary.size).toBe(Buffer.byteLength('# 全局工作原则\n', 'utf8'))
  expect(readPersonalGlobalAgentsDocument(validDir)).toEqual({
    relativePath: GLOBAL_AGENTS_FILENAME,
    isText: true,
    size: Buffer.byteLength('# 全局工作原则\n', 'utf8'),
    content: '# 全局工作原则\n',
  })

  const oversizedDir = configDir('doc-oversized')
  writeFileSync(globalPath(oversizedDir), Buffer.alloc(MAX_GLOBAL_AGENTS_BYTES + 1, 0x61))
  expect(() => readPersonalGlobalAgentsDocument(oversizedDir)).toThrow('64 KB')

  const binaryDir = configDir('doc-binary')
  writeFileSync(globalPath(binaryDir), Buffer.from([0x23, 0x00, 0x61]))
  expect(() => readPersonalGlobalAgentsDocument(binaryDir)).toThrow('二进制')

  const dirTarget = configDir('doc-directory')
  mkdirSync(globalPath(dirTarget))
  expect(getPersonalGlobalAgentsSummary(dirTarget).exists).toBe(false)
  expect(() => readPersonalGlobalAgentsDocument(dirTarget)).toThrow('不是普通文件')

  if (process.platform !== 'win32') {
    const fifoDir = configDir('doc-fifo')
    execFileSync('mkfifo', [globalPath(fifoDir)])
    expect(getPersonalGlobalAgentsSummary(fifoDir).exists).toBe(false)
    expect(() => readPersonalGlobalAgentsDocument(fifoDir)).toThrow('不是普通文件')
  }
})

test('document writer creates, updates with optimistic locking, and rejects oversize, NUL, symlink, or conflict', () => {
  const dir = configDir('doc-write')
  writePersonalGlobalAgentsDocument('# Initial\n', '', dir)
  expect(readFileSync(globalPath(dir), 'utf8')).toBe('# Initial\n')

  writePersonalGlobalAgentsDocument('# Updated\n', '# Initial\n', dir)
  expect(readFileSync(globalPath(dir), 'utf8')).toBe('# Updated\n')

  expect(() => writePersonalGlobalAgentsDocument('# Stale\n', '# Initial\n', dir)).toThrow(/^文件已被外部更新/)
  expect(readFileSync(globalPath(dir), 'utf8')).toBe('# Updated\n')

  const deletedDir = configDir('doc-write-deleted')
  expect(() => writePersonalGlobalAgentsDocument('# Recreate\n', '# Previously existed\n', deletedDir)).toThrow(/^文件已被外部更新/)

  expect(() => writePersonalGlobalAgentsDocument('a\0b', '# Updated\n', dir)).toThrow('二进制')
  expect(() => writePersonalGlobalAgentsDocument('a'.repeat(MAX_GLOBAL_AGENTS_BYTES + 1), '# Updated\n', dir)).toThrow('64 KB')
  expect(readFileSync(globalPath(dir), 'utf8')).toBe('# Updated\n')

  const linkTargetDir = configDir('doc-write-link-target')
  const linkDir = configDir('doc-write-link')
  const targetFile = join(linkTargetDir, 'source.md')
  writeFileSync(targetFile, 'original target')
  symlinkSync(targetFile, globalPath(linkDir))
  expect(() => writePersonalGlobalAgentsDocument('overwrite', 'original target', linkDir)).toThrow('符号链接')
  expect(lstatSync(globalPath(linkDir)).isSymbolicLink()).toBe(true)
  expect(readFileSync(targetFile, 'utf8')).toBe('original target')

  const dirWrite = configDir('doc-write-dir')
  mkdirSync(globalPath(dirWrite))
  expect(() => writePersonalGlobalAgentsDocument('text', '', dirWrite)).toThrow('不是普通文件')
})
