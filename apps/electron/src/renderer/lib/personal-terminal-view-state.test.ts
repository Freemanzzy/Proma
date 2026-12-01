import { describe, expect, test } from 'bun:test'
import { PersonalTerminalViewState, PersonalTerminalReplayCursor, personalTerminalSize } from './personal-terminal-view-state'

describe('personal terminal view recovery', () => {
  test('exit before a stale running snapshot, metadata poll or input completion cannot restore input or erase exit code', () => {
    const state = new PersonalTerminalViewState()
    state.snapshot(123)
    expect(state.canInput).toBe(true)
    state.exit(7)
    state.snapshot(123)
    state.metadata('running')
    expect(state.canInput).toBe(false)
    expect(state.label('已发送')).toBe('终端已退出（7）')
    state.metadata('exited')
    state.unavailable()
    expect(state.label('终端不可用或未授权')).toBe('终端已退出（7）')
  })
  test('an exited snapshot or metadata is also terminal; later precise exit code is retained', () => {
    for (const source of ['snapshot', 'metadata']) {
      const state = new PersonalTerminalViewState()
      if (source === 'snapshot') state.snapshot(0)
      else state.metadata('exited')
      state.snapshot(123)
      expect(state.canInput).toBe(false)
      state.exit(0)
      state.metadata('running')
      expect(state.label('running')).toBe('终端已退出（0）')
    }
  })
  test('resync replaces skipped output with snapshot and deduplicates queued/live sequences', () => {
    const cursor = new PersonalTerminalReplayCursor()
    let output = ''
    const render = (sequence: number, data: string) => { if (cursor.accept(sequence)) output += data }
    render(1, 'first\n')
    // Slow delivery skips 2..8. Snapshot includes 1..10; queued 9/10 must not replay.
    const snapshot = Array.from({ length: 10 }, (_, i) => `line-${i + 1}\n`).join('')
    cursor.snapshot(10)
    output = snapshot
    for (const sequence of [9, 10, 11, 11, 12]) render(sequence, `line-${sequence}\n`)
    expect(output).toBe(snapshot + 'line-11\nline-12\n')
  })
  test('only finite positive supported desktop dimensions are accepted', () => {
    expect(personalTerminalSize(92, 31)).toEqual({ cols: 92, rows: 31 })
    for (const cols of [undefined, NaN, Infinity, 0, -1, 501, 1.5]) expect(personalTerminalSize(cols, 24)).toBeUndefined()
    expect(personalTerminalSize(80, 0)).toBeUndefined()
  })
})
