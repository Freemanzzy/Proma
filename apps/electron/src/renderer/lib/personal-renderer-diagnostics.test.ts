import { beforeEach, describe, expect, test } from 'bun:test'
import {
  installPersonalRendererErrorHandlers,
  normalizeRendererError,
  reportPersonalRendererError,
  resetPersonalRendererErrorDedupeForTests,
} from './personal-renderer-diagnostics'
import type { PersonalRendererErrorReport } from '../../types/personal-renderer-diagnostics'

describe('personal-renderer-diagnostics (renderer)', () => {
  beforeEach(() => {
    resetPersonalRendererErrorDedupeForTests()
  })

  test('normalizeRendererError handles Error, string, object and primitives', () => {
    expect(normalizeRendererError(new TypeError('bad value'))).toEqual({
      name: 'TypeError',
      message: 'bad value',
    })
    expect(normalizeRendererError('plain boom')).toEqual({
      name: 'Error',
      message: 'plain boom',
    })
    expect(normalizeRendererError({ name: 'CustomErr', message: 'details' })).toEqual({
      name: 'CustomErr',
      message: 'details',
    })
    expect(normalizeRendererError(null)).toEqual({
      name: 'Error',
      message: 'Unknown error',
    })
  })

  test('reportPersonalRendererError deduplicates identical errors within 30s window', () => {
    const sent: PersonalRendererErrorReport[] = []
    let currentTime = 10_000
    const sender = (item: PersonalRendererErrorReport) => {
      sent.push(item)
    }

    const report: PersonalRendererErrorReport = {
      kind: 'error-boundary',
      boundary: 'app',
      name: 'TypeError',
      message: 'x is undefined',
    }

    expect(reportPersonalRendererError(report, () => currentTime, sender)).toBe(true)
    currentTime += 5_000
    expect(reportPersonalRendererError(report, () => currentTime, sender)).toBe(false)
    currentTime += 30_000
    expect(reportPersonalRendererError(report, () => currentTime, sender)).toBe(true)
    expect(sent).toHaveLength(2)
  })

  test('reportPersonalRendererError swallows async rejections and sync throws', () => {
    expect(
      reportPersonalRendererError(
        { kind: 'window-error', name: 'Error', message: 'reject' },
        () => 1,
        () => Promise.reject(new Error('ipc denied')),
      ),
    ).toBe(true)

    expect(
      reportPersonalRendererError(
        { kind: 'window-error', name: 'Error', message: 'throw' },
        () => 2,
        () => {
          throw new Error('sync boom')
        },
      ),
    ).toBe(false)
  })

  test('installPersonalRendererErrorHandlers forwards error and unhandledrejection events', () => {
    const listeners = new Map<string, Set<EventListener>>()
    const fakeWindow = {
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn as EventListener)
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        listeners.get(type)?.delete(fn as EventListener)
      },
    } as unknown as Window

    const reports: PersonalRendererErrorReport[] = []
    const uninstall = installPersonalRendererErrorHandlers(fakeWindow, (r) => reports.push(r))

    for (const fn of listeners.get('error') ?? []) {
      fn({
        error: new RangeError('out of bounds'),
        filename: 'file:///app/index.js',
        lineno: 77,
      } as unknown as Event)
    }
    for (const fn of listeners.get('unhandledrejection') ?? []) {
      fn({
        reason: new Error('network failed'),
      } as unknown as Event)
    }

    expect(reports).toEqual([
      {
        kind: 'window-error',
        name: 'RangeError',
        message: 'out of bounds',
        source: 'file:///app/index.js:77',
      },
      {
        kind: 'unhandled-rejection',
        name: 'Error',
        message: 'network failed',
      },
    ])

    uninstall()
    expect(listeners.get('error')?.size ?? 0).toBe(0)
    expect(listeners.get('unhandledrejection')?.size ?? 0).toBe(0)
  })
})
