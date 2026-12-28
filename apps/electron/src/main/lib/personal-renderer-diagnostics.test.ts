import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import {
  attachPersonalRendererDiagnostics,
  extractSafeComponentTrail,
  extractSafeSourceTag,
  formatPersonalConsoleErrorSummary,
  formatPersonalRendererErrorSummary,
  isTrustedDesktopRendererUrl,
  registerPersonalRendererDiagnosticsIpc,
} from './personal-renderer-diagnostics'
import { PERSONAL_RENDERER_DIAGNOSTICS_CHANNELS } from '../../types/personal-renderer-diagnostics'

describe('personal-renderer-diagnostics (main)', () => {
  test('only trusts desktop file: and local dev vite URLs', () => {
    expect(isTrustedDesktopRendererUrl('file:///Applications/Proma.app/Contents/Resources/app.asar/dist/renderer/index.html')).toBe(true)
    expect(isTrustedDesktopRendererUrl('http://127.0.0.1:5173/')).toBe(true)
    expect(isTrustedDesktopRendererUrl('http://127.0.0.1:5173.attacker.example/')).toBe(false)
    expect(isTrustedDesktopRendererUrl('file://evil.example/index.html')).toBe(false)
    expect(isTrustedDesktopRendererUrl('https://remote.example/app/')).toBe(false)
    expect(isTrustedDesktopRendererUrl('http://127.0.0.1:17888/app/')).toBe(false)
    expect(isTrustedDesktopRendererUrl('')).toBe(false)
  })

  test('extractSafeSourceTag strips local directories and query strings', () => {
    expect(extractSafeSourceTag('file:///Users/alice/Proma/assets/index-Ab12.js?token=secret', 42)).toBe('index-Ab12.js:42')
    expect(extractSafeSourceTag('http://127.0.0.1:5173/src/renderer/App.tsx#hash', 9)).toBe('App.tsx:9')
    expect(extractSafeSourceTag('C:\\Users\\alice\\bundle.js')).toBe('bundle.js')
    expect(extractSafeSourceTag('')).toBe('')
  })

  test('extractSafeComponentTrail extracts up to 6 safe component names', () => {
    const stack = [
      '',
      '    at BrokenLeaf (file:///Users/alice/app.js:10:2)',
      '    at LeftSidebar (http://127.0.0.1:5173/src/LeftSidebar.tsx:12:4)',
      '    at PersonalPanelErrorBoundary (http://127.0.0.1:5173/src/Error.tsx:1:1)',
      '    at div',
      '    at AppShell (file:///app.js:1:1)',
      '    at App (file:///app.js:1:1)',
      '    at ExtraOuter (file:///app.js:1:1)',
    ].join('\n')
    expect(extractSafeComponentTrail(stack)).toBe(
      'BrokenLeaf<LeftSidebar<PersonalPanelErrorBoundary<div<AppShell<App',
    )
  })

  test('formatPersonalRendererErrorSummary validates and sanitizes secrets/paths', () => {
    expect(formatPersonalRendererErrorSummary(null)).toBeNull()
    expect(formatPersonalRendererErrorSummary({ kind: 'unknown', name: 'Error', message: 'x' })).toBeNull()

    const summary = formatPersonalRendererErrorSummary({
      kind: 'error-boundary',
      boundary: 'left-sidebar',
      name: 'TypeError',
      message: 'Failed at /Users/alice/secret with Bearer abc123 and sk-1234567890abcdef alice@example.com',
      componentStack: '\n    at SessionRow (file:///Users/alice/a.js:1:1)\n    at LeftSidebar (file:///Users/alice/b.js:1:1)',
      source: 'file:///Users/alice/assets/main-1.js?key=xyz',
    })

    expect(summary).not.toBeNull()
    expect(summary).toContain('event=renderer-error kind=error-boundary boundary=left-sidebar name=TypeError')
    expect(summary).toContain('stack=SessionRow<LeftSidebar')
    expect(summary).toContain('src=main-1.js')
    expect(summary).not.toContain('alice')
    expect(summary).not.toContain('abc123')
    expect(summary).not.toContain('sk-1234567890abcdef')
    expect(summary).not.toContain('xyz')
  })

  test('formatPersonalConsoleErrorSummary captures error level only and skips internal prefixes', () => {
    expect(formatPersonalConsoleErrorSummary({ level: 'info', message: 'hello' })).toBeNull()
    expect(formatPersonalConsoleErrorSummary({ level: 'warning', message: 'warn' })).toBeNull()
    expect(formatPersonalConsoleErrorSummary({ level: 2, message: 'warn' })).toBeNull()
    expect(formatPersonalConsoleErrorSummary({ level: 'error', message: '[PersonalRendererDiagnostics] dup' })).toBeNull()
    expect(formatPersonalConsoleErrorSummary({ level: 'error', message: '[TabErrorBoundary] dup' })).toBeNull()

    const modern = formatPersonalConsoleErrorSummary({
      level: 'error',
      message: 'Uncaught ReferenceError: foo is not defined at /Users/bob/app.js',
      sourceId: 'file:///Users/bob/assets/index.js?v=1',
      lineNumber: 88,
    })
    expect(modern).toContain('event=renderer-console-error src=index.js:88')
    expect(modern).not.toContain('bob')

    const legacy = formatPersonalConsoleErrorSummary({
      level: 3,
      message: 'Legacy crash',
      sourceId: 'http://127.0.0.1:5173/main.tsx',
      lineNumber: 12,
    })
    expect(legacy).toBe('event=renderer-console-error src=main.tsx:12 msg=Legacy crash')
  })

  test('attachPersonalRendererDiagnostics logs console errors and unresponsive duration', () => {
    const winEmitter = new EventEmitter()
    const wcEmitter = new EventEmitter()
    const fakeWin = Object.assign(winEmitter, { webContents: wcEmitter }) as unknown as BrowserWindow

    const errors: string[] = []
    const infos: string[] = []
    let currentTime = 1_000

    attachPersonalRendererDiagnostics(
      fakeWin,
      {
        recordError: (msg) => errors.push(msg),
        recordInfo: (msg) => infos.push(msg),
      },
      () => currentTime,
    )

    // Electron 43 object event signature
    wcEmitter.emit('console-message', {
      level: 'error',
      message: 'Boom modern',
      lineNumber: 15,
      sourceId: 'file:///app/index.js',
    })
    // Legacy positional signature
    wcEmitter.emit('console-message', {}, 3, 'Boom legacy', 21, 'file:///app/chunk.js')
    // Non-error ignored
    wcEmitter.emit('console-message', { level: 'warning', message: 'Ignored warn' })

    winEmitter.emit('unresponsive')
    currentTime = 4_250
    winEmitter.emit('responsive')

    expect(errors).toEqual([
      'event=renderer-console-error src=index.js:15 msg=Boom modern',
      'event=renderer-console-error src=chunk.js:21 msg=Boom legacy',
    ])
    expect(infos).toEqual([
      'event=window-unresponsive',
      'event=window-responsive durationMs=3250',
    ])
  })

  test('registerPersonalRendererDiagnosticsIpc filters untrusted sender frames', () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => void>()
    const errors: string[] = []
    registerPersonalRendererDiagnosticsIpc(
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (event: IpcMainInvokeEvent, input: unknown) => void)
        },
      },
      { recordError: (msg) => errors.push(msg) },
    )

    const handler = handlers.get(PERSONAL_RENDERER_DIAGNOSTICS_CHANNELS.reportError)
    expect(handler).toBeDefined()

    const payload = { kind: 'window-error', name: 'TypeError', message: 'Cannot read x' }
    handler!({ senderFrame: { url: 'https://untrusted.example/app' } } as unknown as IpcMainInvokeEvent, payload)
    handler!({ senderFrame: null } as unknown as IpcMainInvokeEvent, payload)
    expect(errors).toEqual([])

    handler!({ senderFrame: { url: 'file:///Applications/Proma.app/index.html' } } as unknown as IpcMainInvokeEvent, payload)
    expect(errors).toEqual(['event=renderer-error kind=window-error name=TypeError msg=Cannot read x'])
  })
})
