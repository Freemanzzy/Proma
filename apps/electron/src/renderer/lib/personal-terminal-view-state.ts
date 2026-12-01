/** State which may not be rolled back by a delayed snapshot or metadata poll. */
export class PersonalTerminalViewState {
  exited = false
  private exitCode?: number
  private ready = false

  exit(code?: number): void {
    this.exited = true
    this.ready = false
    if (code !== undefined) this.exitCode = code
  }

  snapshot(pid: number): void {
    if (pid === 0) this.exit()
    this.ready = !this.exited
  }

  metadata(status?: string): void { if (status === 'exited') this.exit() }
  unavailable(): void { this.ready = false }
  get canInput(): boolean { return this.ready && !this.exited }
  label(alive: string): string { return this.exited ? `终端已退出${this.exitCode === undefined ? '' : `（${this.exitCode}）`}` : alive }
}

/** Shared by live delivery and snapshot replay so stale/duplicate sequences are ignored. */
export class PersonalTerminalReplayCursor {
  private sequence = 0
  snapshot(sequence: number): void { this.sequence = sequence }
  accept(sequence: number): boolean {
    if (sequence <= this.sequence) return false
    this.sequence = sequence
    return true
  }
}

export function personalTerminalSize(cols?: number, rows?: number): { cols: number; rows: number } | undefined {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols! >= 1 && rows! >= 1 && cols! <= 500 && rows! <= 500
    ? { cols: cols!, rows: rows! } : undefined
}
