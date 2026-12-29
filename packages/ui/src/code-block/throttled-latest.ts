/**
 * 节流且"总是应用最新值"的调度器（CodeBlock 流式高亮使用）。
 *
 * 距上次应用已超过节流间隔 → 立即应用；否则只保留一个待执行定时器，触发时应用**最新**推入的值
 * （而不是安排定时器时捕获的旧值），所以流式输出期间切换配色/明暗/语言不会停在旧主题。
 * 抽成独立函数以便用假时钟单测。
 */
export interface ThrottleClock<TTimer = ReturnType<typeof setTimeout>> {
  now: () => number
  setTimer: (callback: () => void, delayMs: number) => TTimer
  clearTimer: (timer: TTimer) => void
}

export interface ThrottledLatest<T> {
  /** 推入最新值；可能立即应用，也可能等到当前待执行定时器触发时应用。 */
  push: (value: T) => void
  /** 取消待执行定时器（卸载时调用）。 */
  cancel: () => void
}

/**
 * 默认全局时钟：所有宿主定时器函数均经闭包调用，确保在 Chromium / WebIDL 环境下
 * `setTimeout` / `clearTimeout` 的 receiver 始终是 `globalThis`，避免 `clock.clearTimer(timer)`
 * 因 `this` 指向 `clock` 对象而抛出 `TypeError: Illegal invocation`。
 */
export function createGlobalThrottleClock(): ThrottleClock<ReturnType<typeof setTimeout>> {
  return {
    now: () => Date.now(),
    setTimer: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimer: (timer) => { globalThis.clearTimeout(timer) },
  }
}

export function createThrottledLatest<T, TTimer = ReturnType<typeof setTimeout>>(
  throttleMs: number,
  apply: (value: T) => void,
  clock: ThrottleClock<TTimer>,
): ThrottledLatest<T> {
  let latest: { value: T } | null = null
  let timer: TTimer | null = null
  let lastAppliedAt = clock.now()

  return {
    push(value) {
      latest = { value }
      // 已有待执行定时器：它触发时会读取 latest，不需要重新安排。
      if (timer !== null) return
      const elapsed = clock.now() - lastAppliedAt
      if (elapsed >= throttleMs) {
        lastAppliedAt = clock.now()
        apply(value)
        return
      }
      timer = clock.setTimer(() => {
        timer = null
        lastAppliedAt = clock.now()
        if (latest) apply(latest.value)
      }, throttleMs - elapsed)
    },
    cancel() {
      if (timer !== null) {
        const activeTimer = timer
        timer = null
        clock.clearTimer(activeTimer)
      }
    },
  }
}
