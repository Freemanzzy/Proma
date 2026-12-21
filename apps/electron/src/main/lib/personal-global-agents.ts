import { closeSync, fstatSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import type { PromaProjectInstructionFile } from './adapters/pi-resource-loader-overrides'

export const GLOBAL_AGENTS_FILENAME = 'GLOBAL_AGENTS.md'
export const MAX_GLOBAL_AGENTS_BYTES = 64 * 1024

const GLOBAL_AGENTS_TOO_LARGE_WARNING = '[全局指令] GLOBAL_AGENTS.md 超过 64 KB 上限，已跳过本轮注入'

export function getPersonalGlobalAgentsPath(configDir: string = getConfigDir()): string {
  return join(configDir, GLOBAL_AGENTS_FILENAME)
}

export function readPersonalGlobalAgentsFile(configDir: string = getConfigDir()): PromaProjectInstructionFile | undefined {
  const filePath = getPersonalGlobalAgentsPath(configDir)
  let fd: number | undefined
  try {
    fd = openRegularFileSync(filePath)
    const size = fstatSync(fd).size
    if (size === 0) return undefined
    if (size > MAX_GLOBAL_AGENTS_BYTES) {
      console.warn(GLOBAL_AGENTS_TOO_LARGE_WARNING)
      return undefined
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
        console.warn(GLOBAL_AGENTS_TOO_LARGE_WARNING)
        return undefined
      }
    }

    if (bytesReadTotal === 0) return undefined
    const contentBuffer = buffer.subarray(0, bytesReadTotal)
    if (contentBuffer.includes(0x00)) {
      console.warn('[全局指令] GLOBAL_AGENTS.md 包含二进制内容，已跳过本轮注入')
      return undefined
    }
    const content = contentBuffer.toString('utf8')
    if (content.trim().length === 0) return undefined
    return { path: filePath, content }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    console.warn(
      '[全局指令] 读取 GLOBAL_AGENTS.md 失败，已跳过本轮注入:',
      error instanceof Error ? error.message : String(error),
    )
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function prependPersonalGlobalAgentsFile(
  files: PromaProjectInstructionFile[],
  options: { confined?: boolean; configDir?: string } = {},
): PromaProjectInstructionFile[] {
  if (options.confined === true) return files
  const globalFile = readPersonalGlobalAgentsFile(options.configDir)
  return globalFile ? [globalFile, ...files] : files
}
