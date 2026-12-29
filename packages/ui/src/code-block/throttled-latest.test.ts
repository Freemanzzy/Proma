import { describe, expect, test } from 'bun:test'
import { createGlobalThrottleClock, createThrottledLatest, type ThrottleClock } from './throttled-latest'

/** 手动推进的假时钟。 */
function fakeClock(start = 1_000) {
  let current = start
  let nextId = 1
  const timers = new Map<number, { at: number; callback: () => void }>()
  const clock: ThrottleClock<number> = {
    now: () => current,
    setTimer: (callback, delayMs) => {
      const id = nextId++
      timers.set(id, { at: current + delayMs, callback })
      return id
    },
    clearTimer: (id) => { timers.delete(id) },
  }
  const advance = (ms: number): void => {
    const target = current + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      current = due[1].at
      due[1].callback()
    }
    current = target
  }
  return { clock, advance, pending: () => timers.size }
}

describe('createThrottledLatest', () => {
  test('距上次超过节流间隔时立即应用', () => {
    const { clock, advance } = fakeClock()
    const applied: string[] = []
    const scheduler = createThrottledLatest<string, number>(80, (value) => applied.push(value), clock)
    advance(100)
    scheduler.push('a')
    expect(applied).toEqual(['a'])
  })

  test('节流窗口内只安排一个定时器，到点应用', () => {
    const { clock, advance, pending } = fakeClock()
    const applied: string[] = []
    const scheduler = createThrottledLatest<string, number>(80, (value) => applied.push(value), clock)
    scheduler.push('a')
    expect(applied).toEqual([])
    expect(pending()).toBe(1)
    scheduler.push('b')
    expect(pending()).toBe(1)
    advance(80)
    expect(applied).toEqual(['b'])
  })

  test('待执行定时器期间切换配色：触发时应用最新主题而不是旧主题（回归）', () => {
    const { clock, advance } = fakeClock()
    const applied: Array<{ code: string; theme: string }> = []
    const scheduler = createThrottledLatest<{ code: string; theme: string }, number>(80, (value) => applied.push(value), clock)
    scheduler.push({ code: 'x', theme: 'github-dark' })
    advance(30)
    scheduler.push({ code: 'x', theme: 'github-light-high-contrast' })
    advance(60)
    expect(applied).toEqual([{ code: 'x', theme: 'github-light-high-contrast' }])
    // 之后没有残留定时器把旧主题写回。
    advance(500)
    expect(applied).toHaveLength(1)
  })

  test('应用后重新进入节流窗口；窗口外的新值再次立即应用', () => {
    const { clock, advance } = fakeClock()
    const applied: string[] = []
    const scheduler = createThrottledLatest<string, number>(80, (value) => applied.push(value), clock)
    advance(100)
    scheduler.push('a')
    scheduler.push('b')
    expect(applied).toEqual(['a'])
    advance(80)
    expect(applied).toEqual(['a', 'b'])
    advance(100)
    scheduler.push('c')
    expect(applied).toEqual(['a', 'b', 'c'])
  })

  test('cancel 取消待执行应用，之后可以重新推入', () => {
    const { clock, advance, pending } = fakeClock()
    const applied: string[] = []
    const scheduler = createThrottledLatest<string, number>(80, (value) => applied.push(value), clock)
    scheduler.push('a')
    scheduler.cancel()
    expect(pending()).toBe(0)
    advance(500)
    expect(applied).toEqual([])
    scheduler.push('b')
    expect(applied).toEqual(['b'])
  })

  test('createGlobalThrottleClock 在严格校验 WebIDL this 接收者的浏览器环境下不抛 Illegal invocation（回归）', () => {
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    const scheduled = new Set<number>()
    let nextId = 1

    const strictSetTimeout = function (this: unknown, _cb: () => void, _ms?: number): number {
      if (this !== globalThis) throw new TypeError('Illegal invocation')
      const id = nextId++
      scheduled.add(id)
      return id
    }
    const strictClearTimeout = function (this: unknown, id?: number): void {
      if (this !== globalThis) throw new TypeError('Illegal invocation')
      if (typeof id === 'number') scheduled.delete(id)
    }

    ;(globalThis as unknown as Record<string, unknown>).setTimeout = strictSetTimeout
    ;(globalThis as unknown as Record<string, unknown>).clearTimeout = strictClearTimeout
    try {
      // 反证：直接把原生 clearTimeout 挂在 clock 对象上会在 cancel() 时抛 Illegal invocation
      const broken = createThrottledLatest<string, number>(80, () => {}, {
        now: () => 1_000,
        setTimer: (cb, ms) => globalThis.setTimeout(cb, ms) as unknown as number,
        clearTimer: strictClearTimeout as unknown as (timer: number) => void,
      })
      broken.push('streaming-chunk')
      expect(() => broken.cancel()).toThrow(TypeError)

      // 正证：createGlobalThrottleClock 通过闭包以 globalThis 调用，cancel() 正常清理且不抛错
      const safe = createThrottledLatest(80, () => {}, createGlobalThrottleClock())
      safe.push('streaming-chunk')
      expect(() => safe.cancel()).not.toThrow()
      expect(scheduled.size).toBe(1) // 仅剩上面 broken 泄漏的那一条，safe 已清理干净
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
})
