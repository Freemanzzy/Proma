// Run each potentially blocking operation in an externally timed process.
import { mock } from 'bun:test'
import { join, basename, dirname } from 'node:path'
import { unlinkSync, mkdirSync } from 'node:fs'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
const [mode, path] = process.argv.slice(2) as [string, string]
mock.module('electron', () => ({ app: { isPackaged: false, getPath: () => dirname(path) }, dialog: {}, BrowserWindow: {} }))
let value: unknown
try {
  if (mode === 'race-directory-preview') {
    const originalStat = fs.statSync
    let replaced = false
    mock.module('node:fs', () => ({ ...fs, statSync: (p: any, ...args: any[]) => {
      const st = (originalStat as any)(p, ...args)
      if (p === path && !replaced) { replaced = true; unlinkSync(path); mkdirSync(path) }
      return st
    } }))
    value = (await import('../file-preview-service')).resolveAndReadFile(path)
  } else if (mode.startsWith('race-')) {
    // Deterministically swap a checked regular file for a FIFO before open.
    const originalStat = fs.statSync
    const originalAsyncStat = fsPromises.stat
    const swap = () => { unlinkSync(path); Bun.spawnSync(['mkfifo', path]) }
    if (mode === 'race-sync') mock.module('node:fs', () => ({ ...fs, statSync: (p: any, ...args: any[]) => { const st = (originalStat as any)(p, ...args); if (p === path) swap(); return st } }))
    else mock.module('node:fs/promises', () => ({ ...fsPromises, stat: async (p: any, ...args: any[]) => { const st = await (originalAsyncStat as any)(p, ...args); if (p === path) swap(); return st } }))
    const helper = await import('../personal-safe-file-read')
    value = mode === 'race-sync' ? helper.readRegularFileSync(path) : await helper.readRegularFile(path)
  } else if (mode === 'pdf' || mode === 'office') {
    const service = await import('../file-preview-service')
    value = mode === 'pdf' ? await service.preparePdfPreview(path) : await service.convertOfficeToHtml(path)
  } else if (mode === 'preview') {
    value = (await import('../file-preview-service')).resolveAndReadFile(path)
  } else if (mode === 'diff' || mode === 'diff-git' || mode === 'untracked') {
    const service = await import('../git-diff-service')
    value = mode === 'untracked' ? await service.getUntrackedContent(dirname(path), basename(path), dirname(path))
      : await service.getDiffContents(dirname(path), basename(path), mode === 'diff-git' ? dirname(path) : undefined)
  } else if (mode === 'document') {
    value = await (await import('../document-parser')).extractTextFromFile(path)
  } else if (mode === 'attachment') {
    // Use a synthetic config boundary; don't read/write a real Proma directory.
    mock.module('../config-paths', () => ({ getConfigDir: () => dirname(path), resolveAttachmentPath: (p: string) => join(dirname(path), p), getConversationAttachmentsDir: () => dirname(path) }))
    value = (await import('../attachment-service')).readAttachmentAsBase64(basename(path))
  } else {
    const helper = await import('../personal-safe-file-read')
    if (mode === 'sync') value = helper.readRegularFileSync(path, 'utf8')
    else if (mode === 'async') value = await helper.readRegularFile(path, 'utf8')
    else if (mode === 'copy') { helper.copyRegularFileExclusiveSync(path, path + '.copy'); value = 'copied' }
    else if (mode === 'binary') value = helper.readRegularBinaryBase64Sync(path, 1024)
    else if (mode === 'stream') {
      const stream = await helper.createRegularFileReadStream(path, { encoding: 'utf8' })
      let text = ''; for await (const chunk of stream) text += chunk; value = text
    } else throw Error('unknown mode')
  }
  console.log(JSON.stringify({ ok: true, value }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: (error as NodeJS.ErrnoException).code, message: (error as Error).message }))
}
