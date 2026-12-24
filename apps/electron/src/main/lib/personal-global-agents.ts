import { closeSync, fstatSync, lstatSync, mkdirSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SkillFileContent, WorkspaceMemoryFileSummary } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import { writeTextFileAtomic } from './safe-file'
import type { PromaProjectInstructionFile } from './adapters/pi-resource-loader-overrides'

export const GLOBAL_AGENTS_FILENAME = 'GLOBAL_AGENTS.md'
export const MAX_GLOBAL_AGENTS_BYTES = 64 * 1024

const GLOBAL_AGENTS_TOO_LARGE_WARNING = '[全局指令] GLOBAL_AGENTS.md 超过 64 KB 上限，已跳过本轮注入'

export function getPersonalGlobalAgentsPath(configDir: string = getConfigDir()): string {
  return join(configDir, GLOBAL_AGENTS_FILENAME)
}

type ReadBoundedResult =
  | { kind: 'missing' }
  | { kind: 'too-large' }
  | { kind: 'binary' }
  | { kind: 'ok'; size: number; content: string }

function readPersonalGlobalAgentsBounded(filePath: string): ReadBoundedResult {
  let fd: number | undefined
  try {
    fd = openRegularFileSync(filePath)
    const size = fstatSync(fd).size
    if (size > MAX_GLOBAL_AGENTS_BYTES) {
      return { kind: 'too-large' }
    }
    if (size === 0) {
      return { kind: 'ok', size: 0, content: '' }
    }

    // Read from the already checked descriptor and cap the buffer so a file that
    // grows after fstatSync cannot cause an unbounded allocation or injection.
    const buffer = Buffer.allocUnsafe(MAX_GLOBAL_AGENTS_BYTES + 1)
    let bytesReadTotal = 0
    while (bytesReadTotal < buffer.length) {
      const bytesRead = readSync(fd, buffer, bytesReadTotal, buffer.length - bytesReadTotal, null)
      if (bytesRead === 0) break
      bytesReadTotal += bytesRead
      if (bytesReadTotal > MAX_GLOBAL_AGENTS_BYTES) {
        return { kind: 'too-large' }
      }
    }

    if (bytesReadTotal === 0) {
      return { kind: 'ok', size: 0, content: '' }
    }
    const contentBuffer = buffer.subarray(0, bytesReadTotal)
    if (contentBuffer.includes(0x00)) {
      return { kind: 'binary' }
    }
    return { kind: 'ok', size: bytesReadTotal, content: contentBuffer.toString('utf8') }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing' }
    }
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function isPersonalGlobalAgentsWorkspaceAllowed(
  workspace: { externalAccess?: string } | undefined,
): boolean {
  return workspace !== undefined && workspace.externalAccess !== 'confined'
}

export function getPersonalGlobalAgentsSummary(configDir: string = getConfigDir()): WorkspaceMemoryFileSummary {
  const filePath = getPersonalGlobalAgentsPath(configDir)
  try {
    const st = statSync(filePath)
    return {
      exists: st.isFile(),
      path: filePath,
      size: st.isFile() ? st.size : 0,
      updatedAt: st.isFile() ? st.mtimeMs : undefined,
    }
  } catch {
    return { exists: false, path: filePath, size: 0 }
  }
}

export function readPersonalGlobalAgentsFile(configDir: string = getConfigDir()): PromaProjectInstructionFile | undefined {
  const filePath = getPersonalGlobalAgentsPath(configDir)
  try {
    const result = readPersonalGlobalAgentsBounded(filePath)
    if (result.kind === 'missing') return undefined
    if (result.kind === 'too-large') {
      console.warn(GLOBAL_AGENTS_TOO_LARGE_WARNING)
      return undefined
    }
    if (result.kind === 'binary') {
      console.warn('[全局指令] GLOBAL_AGENTS.md 包含二进制内容，已跳过本轮注入')
      return undefined
    }
    if (result.content.trim().length === 0) return undefined
    return { path: filePath, content: result.content }
  } catch (error) {
    console.warn(
      '[全局指令] 读取 GLOBAL_AGENTS.md 失败，已跳过本轮注入:',
      error instanceof Error ? error.message : String(error),
    )
    return undefined
  }
}

export function readPersonalGlobalAgentsDocument(configDir: string = getConfigDir()): SkillFileContent {
  const filePath = getPersonalGlobalAgentsPath(configDir)
  const result = readPersonalGlobalAgentsBounded(filePath)
  if (result.kind === 'missing') {
    return { relativePath: GLOBAL_AGENTS_FILENAME, isText: true, size: 0, content: '' }
  }
  if (result.kind === 'too-large') {
    throw new Error(`${GLOBAL_AGENTS_FILENAME} 超过 64 KB 上限，无法在编辑器中打开`)
  }
  if (result.kind === 'binary') {
    throw new Error(`${GLOBAL_AGENTS_FILENAME} 包含二进制内容，无法在编辑器中打开`)
  }
  return {
    relativePath: GLOBAL_AGENTS_FILENAME,
    isText: true,
    size: result.size,
    content: result.content,
  }
}

export function writePersonalGlobalAgentsDocument(
  content: string,
  expectedContent?: string,
  configDir: string = getConfigDir(),
): void {
  if (typeof content !== 'string') {
    throw new Error(`${GLOBAL_AGENTS_FILENAME} 内容必须是文本`)
  }
  if (content.includes('\0')) {
    throw new Error(`${GLOBAL_AGENTS_FILENAME} 不支持包含二进制空字节的内容`)
  }
  const byteLen = Buffer.byteLength(content, 'utf8')
  if (byteLen > MAX_GLOBAL_AGENTS_BYTES) {
    throw new Error(`${GLOBAL_AGENTS_FILENAME} 内容过大（${(byteLen / 1024).toFixed(1)} KB），超过 64 KB 上限`)
  }

  const filePath = getPersonalGlobalAgentsPath(configDir)
  let existsOnDisk = false
  try {
    const linkStat = lstatSync(filePath)
    if (linkStat.isSymbolicLink()) {
      throw new Error(`${GLOBAL_AGENTS_FILENAME} 是符号链接，请在源文件位置编辑`)
    }
    if (!linkStat.isFile()) {
      throw new Error(`${GLOBAL_AGENTS_FILENAME} 不是普通文件，无法写入`)
    }
    existsOnDisk = true
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }

  if (expectedContent !== undefined) {
    const currentContent = existsOnDisk ? (readPersonalGlobalAgentsDocument(configDir).content ?? '') : ''
    if (currentContent !== expectedContent) {
      throw new Error('文件已被外部更新。请刷新后再处理你的修改。')
    }
  }

  mkdirSync(dirname(filePath), { recursive: true })
  writeTextFileAtomic(filePath, content)
  console.log(`[全局指令] 已更新 ${GLOBAL_AGENTS_FILENAME}`)
}

export function prependPersonalGlobalAgentsFile(
  files: PromaProjectInstructionFile[],
  options: { confined?: boolean; configDir?: string } = {},
): PromaProjectInstructionFile[] {
  if (options.confined === true) return files
  const globalFile = readPersonalGlobalAgentsFile(options.configDir)
  return globalFile ? [globalFile, ...files] : files
}
