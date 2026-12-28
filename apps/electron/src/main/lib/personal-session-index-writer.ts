/**
 * Coalesced persistence scheduler for large JSON index files (e.g. `agent-sessions.json`).
 *
 * Keeps in-memory state immediately consistent while coalescing bursts of high-frequency
 * metadata updates (`appendAgentMessage`, `updateAgentSessionMeta`) into fewer physical
 * disk rewrites, bounded by both a trailing debounce delay and a maximum wait ceiling.
 */
export interface PersonalCoalescedWriterOptions {
  /** Trailing debounce window in ms. */
  debounceMs: number
  /** Maximum time dirty data can stay unflushed before a forced write in ms. */
  maxWaitMs: number
  /** Synchronous flush implementation that persists the latest snapshot. */
  onFlush: () => void
  /** Optional error hook when timer-triggered flush fails. */
  onError?: (error: unknown) => void
}

export interface PersonalCoalescedWriter {
  /** Mark state dirty and schedule a coalesced flush. */
  schedule(): void
  /** Synchronously flush pending dirty state immediately (idempotent when clean). */
  flushNow(): void
  /** Discard any pending timer/dirty flag (e.g. when a direct synchronous write already succeeded). */
  markClean(): void
  /** Whether there are unflushed changes queued in memory. */
  isDirty(): boolean
}

export function createPersonalCoalescedWriter(options: PersonalCoalescedWriterOptions): PersonalCoalescedWriter {
  let dirty = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null

  const clearTimers = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer)
      maxWaitTimer = null
    }
  }

  const runFlush = (fromTimer: boolean): void => {
    clearTimers()
    if (!dirty) return
    dirty = false
    try {
      options.onFlush()
    } catch (error) {
      // Keep dirty=true so a subsequent flushNow() or before-quit can retry.
      dirty = true
      if (fromTimer) {
        options.onError?.(error)
      } else {
        throw error
      }
    }
  }

  return {
    schedule(): void {
      dirty = true
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => runFlush(true), options.debounceMs)
      debounceTimer.unref?.()

      if (!maxWaitTimer) {
        maxWaitTimer = setTimeout(() => runFlush(true), options.maxWaitMs)
        maxWaitTimer.unref?.()
      }
    },

    flushNow(): void {
      runFlush(false)
    },

    markClean(): void {
      clearTimers()
      dirty = false
    },

    isDirty(): boolean {
      return dirty
    },
  }
}
