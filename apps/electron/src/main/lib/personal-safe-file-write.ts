import { randomBytes } from 'node:crypto'
import { constants as fsConstants, copyFileSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export interface PersonalSafeFileWriteOptions {
  /** Compact JSON (`JSON.stringify(data)`) instead of 2-space pretty printing. */
  compact?: boolean
  /**
   * Minimum interval between `.bak` refreshes for the same `filePath` (ms).
   * When omitted or 0, `.bak` is updated on every write.
   * When positive, an existing `.bak` is refreshed only after the interval elapses
   * (or immediately if `.bak` does not exist yet).
   */
  backupMinIntervalMs?: number
}

const lastBackupRefreshAt = new Map<string, number>()

function randomSiblingTempPath(destPath: string): string {
  const parent = dirname(destPath)
  const stem = basename(destPath)
  return join(parent, `.${stem}.proma-${randomBytes(12).toString('hex')}.tmp`)
}

/**
 * Copy `srcPath` to `destPath` atomically, preferring APFS/CoW clone (`COPYFILE_FICLONE`)
 * into an unpredictable exclusive sibling temp path (`COPYFILE_EXCL`) + `renameSync` so
 * existing `.bak` files are replaced without physical data duplication on APFS, never left
 * half-written, and never follow pre-created symlinks.
 *
 * Falls back to an exclusive regular copy (`COPYFILE_EXCL`) when the filesystem/platform
 * does not support cloning.
 */
export function cloneOrCopyFileAtomic(srcPath: string, destPath: string): void {
  const cloneTmpPath = randomSiblingTempPath(destPath)
  try {
    copyFileSync(srcPath, cloneTmpPath, fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL)
    renameSync(cloneTmpPath, destPath)
    return
  } catch {
    try {
      rmSync(cloneTmpPath, { force: true })
    } catch {
      // Ignore cleanup failure before fallback copy.
    }
  }

  const copyTmpPath = randomSiblingTempPath(destPath)
  try {
    copyFileSync(srcPath, copyTmpPath, fsConstants.COPYFILE_EXCL)
    renameSync(copyTmpPath, destPath)
  } catch (error) {
    try {
      rmSync(copyTmpPath, { force: true })
    } catch {
      // Ignore cleanup failure after copy/rename error.
    }
    throw error
  }
}

/**
 * Determine whether `.bak` should be refreshed for `filePath` under optional throttling.
 */
export function shouldRefreshBackup(filePath: string, bakPath: string, backupMinIntervalMs = 0, now = Date.now()): boolean {
  if (backupMinIntervalMs <= 0) return true
  if (!existsSync(bakPath)) return true
  const lastAt = lastBackupRefreshAt.get(filePath)
  return lastAt === undefined || now - lastAt >= backupMinIntervalMs
}

export function markBackupRefreshed(filePath: string, now = Date.now()): void {
  lastBackupRefreshAt.set(filePath, now)
}

export function resetPersonalSafeFileStateForTests(): void {
  lastBackupRefreshAt.clear()
}

/**
 * Serialize JSON payload in compact or 2-space pretty form.
 */
export function serializeJsonForAtomicWrite(data: object, compact = false): string {
  return compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)
}

/**
 * Atomically write a JSON file with APFS CoW backup cloning and optional compact serialization.
 */
export function writePersonalJsonFileAtomic(
  filePath: string,
  data: object,
  skipBackup = false,
  options?: PersonalSafeFileWriteOptions,
): void {
  const tmpPath = `${filePath}.tmp`
  const bakPath = `${filePath}.bak`
  const backupMinIntervalMs = options?.backupMinIntervalMs ?? 0

  if (!skipBackup && existsSync(filePath) && shouldRefreshBackup(filePath, bakPath, backupMinIntervalMs)) {
    try {
      cloneOrCopyFileAtomic(filePath, bakPath)
      markBackupRefreshed(filePath)
    } catch (error) {
      console.warn(`[安全文件] 创建备份失败 (${bakPath}):`, error)
    }
  }

  const content = serializeJsonForAtomicWrite(data, options?.compact ?? false)
  writeFileSync(tmpPath, content, 'utf-8')
  renameSync(tmpPath, filePath)
}
