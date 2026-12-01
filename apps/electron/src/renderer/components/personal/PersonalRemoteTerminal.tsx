import * as React from 'react'
import { Terminal } from '@xterm/xterm'
import type { TerminalOutputEvent, TerminalSnapshot } from '@proma/shared'
import '@xterm/xterm/css/xterm.css'
import { remoteTerminalInvoke } from '@/lib/personal-remote-terminal'

const KEYS = [['Enter', '\r'], ['Ctrl+C', '\x03'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['Tab', '\t'], ['Esc', '\x1b']] as const

/** Read-only xterm; input stays only in the uncontrolled field and the in-flight frame. */
export function PersonalRemoteTerminal({ terminalId }: { terminalId: string }): React.ReactElement {
  const host = React.useRef<HTMLDivElement>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const [password, setPassword] = React.useState(false)
  const [status, setStatus] = React.useState('正在读取终端…')
  const [available, setAvailable] = React.useState(false)
  const [sending, setSending] = React.useState(false)
  const lifecycle = React.useRef(0)

  React.useEffect(() => {
    const generation = ++lifecycle.current
    setAvailable(false)
    setSending(false)
    setPassword(false)
    if (input.current) input.current.value = ''
    if (!host.current) return
    const term = new Terminal({ disableStdin: true, cursorBlink: false, cols: 80, rows: 24, convertEol: true, fontSize: 12, scrollback: 5_000,
      theme: { background: '#111113', foreground: '#e6e6e9' } })
    term.open(host.current)
    let disposed = false
    let restoring = true
    let sequence = 0
    let restoreGeneration = 0
    let pending: TerminalOutputEvent[] = []
    const render = (event: TerminalOutputEvent): void => {
      if (event.sequence <= sequence) return
      sequence = event.sequence
      term.write(event.data) // No ACK, onData, resize, create or kill from this view.
    }
    const restore = async (): Promise<void> => {
      const revision = ++restoreGeneration
      restoring = true
      pending = []
      try {
        const snapshot = await remoteTerminalInvoke<TerminalSnapshot>('terminal:snapshot', terminalId)
        if (disposed || revision !== restoreGeneration) return
        // Drain older writes before resetting, then replay events newer than the snapshot.
        term.write('', () => {
          if (disposed || revision !== restoreGeneration) return
          term.reset()
          term.resize(snapshot.cols ?? 80, snapshot.rows ?? 24)
          sequence = snapshot.sequence
          term.write(snapshot.output, () => {
            if (disposed || revision !== restoreGeneration) return
            restoring = false
            pending.sort((a, b) => a.sequence - b.sequence).forEach(render)
            pending = []
            setAvailable(snapshot.state.pid !== 0)
            setStatus(snapshot.state.pid === 0 ? '终端已退出' : '桌面尺寸 · 仅输入，不调整终端')
          })
        })
      } catch {
        if (disposed || revision !== restoreGeneration) return
        term.reset()
        pending = []
        restoring = true
        setAvailable(false)
        if (input.current) input.current.value = ''
        setStatus('终端不可用或未授权，请在桌面确认')
      }
    }
    const offOutput = window.electronAPI.onTerminalOutput((event) => {
      if (event.terminalId !== terminalId) return
      if (restoring) pending.push(event)
      else render(event)
    })
    const offExit = window.electronAPI.onTerminalExit((event) => {
      if (event.terminalId !== terminalId) return
      setAvailable(false)
      if (input.current) input.current.value = ''
      setStatus(`终端已退出（${event.exitCode}）`)
    })
    void restore()
    const reconnect = (): void => { void restore() }
    window.addEventListener('proma-web-remote-reconnected', reconnect)
    return () => {
      disposed = true
      if (lifecycle.current === generation) lifecycle.current++
      window.removeEventListener('proma-web-remote-reconnected', reconnect)
      offOutput(); offExit(); term.dispose()
      if (input.current) input.current.value = ''
    }
  }, [terminalId])

  const send = async (mode: 'text' | 'password' | 'key', key?: string): Promise<void> => {
    if (!available || sending) return
    const generation = lifecycle.current
    const data = mode === 'key' ? key! : `${input.current?.value ?? ''}\r`
    if (input.current) input.current.value = '' // Clear synchronously, before any await; never retry.
    setSending(true)
    try {
      await remoteTerminalInvoke('terminal:input', { terminalId, data, mode })
      if (generation === lifecycle.current) setStatus('已发送')
    } catch {
      if (generation === lifecycle.current) setStatus('输入可能未送达；请确认终端状态后再输入，不会自动重发')
    } finally { if (generation === lifecycle.current) setSending(false) }
  }

  return <div data-web-remote-terminal={terminalId} className="flex h-full min-h-0 flex-col bg-[#111113] text-zinc-100">
    <div className="min-h-0 flex-1 overflow-auto p-2"><div ref={host} /></div>
    <div className="shrink-0 space-y-2 border-t border-zinc-700 p-2" data-web-remote-terminal-controls>
      <div role="status" className="text-xs text-zinc-400">{status}</div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={password} onChange={(event) => {
        if (input.current) input.current.value = ''
        setPassword(event.target.checked)
      }} />密码（终端必须已进入隐藏输入提示）</label>
      <form className="flex min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); void send(password ? 'password' : 'text') }}>
        <input key={terminalId} ref={input} aria-label="终端输入" data-web-remote-terminal-input type={password ? 'password' : 'text'} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} disabled={!available || sending} className="min-w-0 flex-1 rounded border border-zinc-600 bg-zinc-900 p-2 text-base" />
        <button type="submit" disabled={!available || sending} className="rounded bg-zinc-700 px-3 py-2">发送</button>
      </form>
      <div className="flex flex-wrap gap-1">{KEYS.map(([label, key]) => <button key={label} type="button" disabled={!available || sending} onClick={() => { void send('key', key) }} className="min-h-10 rounded border border-zinc-600 px-3">{label}</button>)}</div>
    </div>
  </div>
}
