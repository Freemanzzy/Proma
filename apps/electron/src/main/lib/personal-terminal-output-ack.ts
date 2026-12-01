import type { TerminalOutputAck } from '@proma/shared'

export const PERSONAL_TERMINAL_ACK_FALLBACK_MS = 250

/** Main has already buffered the output. A missing desktop consumer must not stall PTY delivery. */
export class PersonalTerminalOutputAckFallback {
  private readonly pending = new Map<string, { sequence: number; timer: ReturnType<typeof setTimeout> }>()

  constructor(private readonly acknowledge: (input: TerminalOutputAck) => void) {}

  schedule(input: TerminalOutputAck): void {
    const current = this.pending.get(input.terminalId)
    if (current?.sequence === input.sequence) return
    this.clearTerminal(input.terminalId)
    const timer = setTimeout(() => {
      if (this.pending.get(input.terminalId)?.timer !== timer) return
      // Remove before acknowledging: the runtime may immediately deliver the next sequence.
      this.pending.delete(input.terminalId)
      this.acknowledge({ terminalId: input.terminalId, sequence: input.sequence })
    }, PERSONAL_TERMINAL_ACK_FALLBACK_MS)
    timer.unref?.()
    // Retain IDs and sequence only, never terminal output or input contents.
    this.pending.set(input.terminalId, { sequence: input.sequence, timer })
  }

  rendererAcknowledged(input: TerminalOutputAck): void {
    if (this.pending.get(input.terminalId)?.sequence === input.sequence) this.clearTerminal(input.terminalId)
  }

  clearTerminal(terminalId: string): void {
    const current = this.pending.get(terminalId)
    if (current) clearTimeout(current.timer)
    this.pending.delete(terminalId)
  }

  clearAll(): void {
    for (const terminalId of this.pending.keys()) this.clearTerminal(terminalId)
  }
}
