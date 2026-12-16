/** Read user-controlled paths without ever waiting for a FIFO writer.
 * Keep following symlinks, as the original fs readers did. Path checks are only
 * an early rejection; the descriptor check after O_NONBLOCK open is authoritative
 * even when an agent replaces the path between stat and open.
 */
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, statSync, writeFileSync, type Stats, type PathLike } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'

export class NotRegularFileError extends Error {
  readonly code = 'ERR_NOT_REGULAR_FILE'
  readonly isDirectory: boolean
  constructor(stat?: Pick<Stats, 'isDirectory'>) {
    super('不是普通文件，无法读取')
    this.name = 'NotRegularFileError'
    this.isDirectory = stat?.isDirectory() ?? false
  }
}
export function isNotRegularFileError(error: unknown): boolean {
  return error instanceof NotRegularFileError || (error as { code?: string } | null)?.code === 'ERR_NOT_REGULAR_FILE'
}

/** Distinguish a benign preview directory from FIFO/socket/device failures, including fd races. */
export function isDirectoryReadError(error: unknown): boolean {
  return isNotRegularFileError(error) && (error as NotRegularFileError).isDirectory === true
}
export function isSpecialFileStat(stat: Pick<Stats, 'isFile' | 'isDirectory'>): boolean {
  return !stat.isFile() && !stat.isDirectory()
}

export function openRegularFileSync(path: PathLike, flags = constants.O_RDONLY): number {
  // Avoid opening device drivers/sockets at all in the common case.
  const pathStat = statSync(path)
  if (!pathStat.isFile()) throw new NotRegularFileError(pathStat)
  const fd = openSync(path, flags | constants.O_NONBLOCK)
  try {
    const openedStat = fstatSync(fd)
    if (!openedStat.isFile()) throw new NotRegularFileError(openedStat)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}
export async function openRegularFile(path: PathLike, flags = constants.O_RDONLY): Promise<FileHandle> {
  const pathStat = await stat(path)
  if (!pathStat.isFile()) throw new NotRegularFileError(pathStat)
  const handle = await open(path, flags | constants.O_NONBLOCK)
  try {
    const openedStat = await handle.stat()
    if (!openedStat.isFile()) throw new NotRegularFileError(openedStat)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}
export function readRegularFileSync(path: PathLike): Buffer
export function readRegularFileSync(path: PathLike, encoding: BufferEncoding): string
export function readRegularFileSync(path: PathLike, encoding?: BufferEncoding): Buffer | string {
  const fd = openRegularFileSync(path)
  try { return encoding ? readFileSync(fd, encoding) : readFileSync(fd) }
  finally { closeSync(fd) }
}
export function readRegularFile(path: PathLike): Promise<Buffer>
export function readRegularFile(path: PathLike, encoding: BufferEncoding): Promise<string>
export async function readRegularFile(path: PathLike, encoding?: BufferEncoding): Promise<Buffer | string> {
  const handle = await openRegularFile(path)
  try { return encoding ? await handle.readFile(encoding) : await handle.readFile() }
  finally { await handle.close() }
}

/** Stream from the checked descriptor, never re-open the pathname. */
export async function createRegularFileReadStream(path: PathLike, options?: Parameters<FileHandle['createReadStream']>[0]) {
  const handle = await openRegularFile(path)
  try { return handle.createReadStream(options) }
  catch (error) { await handle.close(); throw error }
}

/** Payload reader for file:read-binary-base64, after the IPC authorization check. */
export function readRegularBinaryBase64Sync(path: PathLike, maxBytes: number): string | null {
  const fd = openRegularFileSync(path)
  try {
    if (fstatSync(fd).size > maxBytes) return null
    return readFileSync(fd).toString('base64')
  } finally { closeSync(fd) }
}

/** Small text migration copy, retaining source permissions and never overwriting. */
export function copyRegularFileExclusiveSync(source: PathLike, destination: PathLike): void {
  const fd = openRegularFileSync(source)
  try {
    // Exclusive creation fails even if a special destination appears meanwhile.
    const content = readFileSync(fd)
    const mode = fstatSync(fd).mode
    const output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NONBLOCK, mode)
    try { writeFileSync(output, content); fchmodSync(output, mode) }
    finally { closeSync(output) }
  } finally { closeSync(fd) }
}
