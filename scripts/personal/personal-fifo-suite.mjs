/** Fixture-only FIFO regression. No provider requests, no production data. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const q = JSON.stringify
const MESSAGE = '不是普通文件，无法读取'
export async function runFifo(harness, options, result, { waitUntil, delay }) {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture' || options.userAgent !== 'desktop') throw Error('fifo requires desktop + isolated fixture')
  const root = join(homedir(), '.proma-dev-fixture')
  const port = process.env.PROMA_DEV_REMOTE_DEBUGGING_PORT
  if (!/^[0-9]{4,5}$/.test(port || '') || Number(port) > 65535) throw Error('fifo requires explicit dev CDP port')
  const targets = await (await fetch(`http://localhost:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json()
  const target = targets.find(t => t.type === 'page' && new URL(t.url).port === '5173')
  if (!target?.webSocketDebuggerUrl) throw Error('fixture renderer not found')
  const client = new harness.client.constructor(target.webSocketDebuggerUrl)
  let connectTimer
  try {
    await Promise.race([client.connect(), new Promise((_, reject) => { connectTimer = setTimeout(() => reject(Error('desktop CDP connection timeout')), 2000) })])
  } catch (error) { client.close(); throw error }
  finally { clearTimeout(connectTimer) }
  const evaluate = async expression => {
    const response = await client.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: 1500 }, 2000)
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text)
    return response.result.value
  }
  const api = (method, args = []) => evaluate(`window.electronAPI[${q(method)}](...${q(args)})`)
  const checkHeartbeat = async () => {
    const response = await fetch('http://localhost:17889/', { signal: AbortSignal.timeout(2000) })
    if (response.status !== 200) throw Error(`main heartbeat ${response.status}`)
    await response.arrayBuffer()
    return true
  }
  const outcomes = []; const ownedFiles = []
  result.fifo = { outcomes, heartbeatCount: 0, cleaned: false }
  let path
  try {
    await client.command('Runtime.enable'); await client.command('Page.enable')
    const sessions = await api('listAgentSessions')
    const disk = JSON.parse(readFileSync(join(root, 'agent-sessions.json'), 'utf8')).sessions
    const known = sessions.find(s => s.workspaceId === 'fixture-a' && disk.some(d => d.id === s.id))
    const knownPath = known && await api('getAgentSessionPath', [known.workspaceId, known.id])
    if (typeof knownPath !== 'string' || !knownPath.startsWith(root + '/') || await evaluate('window.__PROMA_WEB_REMOTE__===true')) throw Error('desktop fixture proof failed')
    const session = await harness.createHarnessSessionRaw(`Web Remote Harness FIFO ${Date.now()}`, 'fixture-a')
    path = await api('getAgentSessionPath', [session.workspaceId, session.id])
    if (typeof path !== 'string' || !path.startsWith(root + '/') || !path.endsWith('/' + session.id)) throw Error('unsafe FIFO directory')
    await waitUntil(client, `!!document.querySelector('[data-session-switch-id="${session.id}"]')`, 10000)
    await evaluate(`document.querySelector('[data-session-switch-id="${session.id}"]').click();true`)
    await evaluate(`window.__fifoChanged=[];window.__fifoUnsubscribe=window.electronAPI.onWorkspaceFilesChanged(paths=>window.__fifoChanged.push(...(paths||[])));true`)
    // Simulate only the renderer's running flag, never start a provider request.
    // This exercises the production watcher -> session-file-changes -> preview IPC.
    await evaluate(`(async () => {
      const source = await fetch('/hooks/useGlobalAgentListeners.ts').then(r => r.text())
      const url = source.match(/from ["']([^"']*jotai\\.js[^"']*)["']/)?.[1]
      if (!url) throw Error('Jotai dev module not found')
      const j = await import(url)
      const a = await import('/atoms/agent-atoms.ts')
      const store = j.getDefaultStore()
      const id = ${q(session.id)}
      window.__fifoRendererFixture = { store, a, id, previous: store.get(a.agentStreamingStatesAtom).get(id) }
      store.set(a.agentSessionPathMapAtom, previous => new Map(previous).set(id, ${q(path)}))
      store.set(a.agentStreamingStatesAtom, previous => new Map(previous).set(id, { running: true, startedAt: Date.now() }))
      return true
    })()`)
    result.fifo.watcherOnlyStart = Date.now()
    for (const name of ['harness.pipe', 'harness.txt']) {
      const file = join(path, name); execFileSync('mkfifo', [file], { timeout: 1000 }); ownedFiles.push(file)
    }
    const linked = join(path, 'harness-link.txt'); symlinkSync(join(path, 'harness.txt'), linked); ownedFiles.push(linked)
    const regular = join(path, 'regular.txt'); writeFileSync(regular, 'regular content'); ownedFiles.push(regular)
    await waitUntil(client, `window.__fifoChanged?.includes(${q(join(path, 'harness.txt'))})`, 10000)
    await waitUntil(client, `window.__fifoRendererFixture.store.get(window.__fifoRendererFixture.a.agentNonGitFileChangesAtom).get(${q(session.id)})?.some(x=>x.path===${q(regular)})`, 10000)
    outcomes.push({ method: 'running-watcher-skips-special-and-keeps-regular-change', ok: true })
    await delay(300)
    result.fifo.watcherOnlyEnd = Date.now()
    await evaluate(`(()=>{const f=window.__fifoRendererFixture;f.store.set(f.a.agentStreamingStatesAtom,previous=>{const next=new Map(previous);if(f.previous)next.set(f.id,f.previous);else next.delete(f.id);return next});delete window.__fifoRendererFixture;return true})()`)
    const access = { sessionId: session.id, workspaceSlug: 'default' }
    for (const [method, args] of [
      ['listDirectory', [path, access]], ['listAttachedDirectory', [path, access]],
      ['getUnstagedChanges', [path, path, undefined, [], session.id]],
      ['searchWorkspaceFiles', [path, 'harness', 20, [], [path]]],
    ]) {
      const value = await api(method, args)
      if (method.startsWith('list') && !value.some(f => f.name === 'harness.txt')) throw Error('FIFO missing from file list')
      if (method === 'searchWorkspaceFiles' && !value.entries.some(f => f.name === 'harness.txt')) throw Error('FIFO missing from @ search')
      outcomes.push({ method, ok: true }); await checkHeartbeat(); result.fifo.heartbeatCount++
    }
    for (const name of ['harness.pipe', 'harness.txt', 'harness-link.txt']) {
      const file = join(path, name)
      for (const [method, args] of [
        ['resolveAndReadFile', [file, access]], ['readBinaryBase64', [file, access]],
        ['readAttachedFile', [file, session.id, 'default']],
        ['getDiffContents', [{ dirPath: path, filePath: name, sessionId: session.id }]],
        ['getUntrackedContent', [{ dirPath: path, filePath: name, sessionId: session.id }]],
      ]) {
        const start = Date.now()
        const actual = await evaluate(`window.electronAPI[${q(method)}](...${q(args)}).then(value=>({ok:true,value}),error=>({ok:false,message:String(error)}))`)
        if (actual.ok || !actual.message.includes(MESSAGE) || Date.now() - start >= 1000) throw Error(`${method} failed FIFO rejection: ${q(actual)}`)
        outcomes.push({ method, file: name, ok: true, elapsedMs: Date.now() - start })
        await checkHeartbeat(); result.fifo.heartbeatCount++
      }
    }
    const preview = await api('resolveAndReadFile', [regular, access])
    if (preview?.content !== 'regular content') throw Error('regular preview regressed')
    const base64 = await api('readAttachedFile', [regular, session.id, 'default'])
    if (base64 !== Buffer.from('regular content').toString('base64')) throw Error('regular attachment regressed')
    // Exercise actual desktop file-tree preview, not just direct handler calls.
    await evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.innerText.trim()==='文件')?.click();true`)
    await evaluate(`Array.from(document.querySelectorAll('button[role="tab"]')).find(x=>x.innerText.trim()==='会话文件')?.click();true`)
    await waitUntil(client, `Array.from(document.querySelectorAll('.file-tree-row')).some(x=>Array.from(x.querySelectorAll('span')).some(s=>s.textContent==='harness.txt'))`, 10000)
    await evaluate(`Array.from(document.querySelectorAll('.file-tree-row')).find(x=>Array.from(x.querySelectorAll('span')).some(s=>s.textContent==='harness.txt')).click();true`)
    await waitUntil(client, `document.body.innerText.includes(${q(MESSAGE)})`, 10000)
    outcomes.push({ method: 'desktop-file-tree-preview-message', ok: true })
    await evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.innerText.trim()==='改动')?.click();true`)
    outcomes.push({ method: 'desktop-changes-panel', ok: true })
    // A diff tab must surface a failed refresh instead of showing stale text or closing.
    const diffFile = join(path, 'diff-content.txt')
    writeFileSync(diffFile, 'FIFO_DIFF_BEFORE\n'); ownedFiles.push(diffFile)
    await evaluate(`(async () => {
      const source = await fetch('/hooks/useGlobalAgentListeners.ts').then(r => r.text())
      const url = source.match(/from ["']([^"']*jotai\\.js[^"']*)["']/)?.[1]
      if (!url) throw Error('Jotai dev module not found')
      const j = await import(url)
      const a = await import('/atoms/agent-atoms.ts')
      const p = await import('/atoms/preview-atoms.ts')
      const opener = await import('/components/diff/preview-opener.ts')
      window.__fifoDiffFixture = { store: j.getDefaultStore(), a, p, opener, id: ${q(session.id)} }
      return true
    })()`)
    const openDiff = file => evaluate(`(() => {
      const f = window.__fifoDiffFixture
      f.opener.openPreviewInStore(f.store, f.id, { filePath: ${q(file)}, dirPath: ${q(path)}, previewOnly: false })
      return true
    })()`)
    const diffStaysOpen = file => `(() => {
      const f = window.__fifoDiffFixture
      const active = f.store.get(f.p.previewFileMapAtom).get(f.id)
      return f.store.get(f.p.previewPanelOpenMapAtom).get(f.id) === true
        && active?.filePath === ${q(file)} && active.previewOnly === false
        && f.store.get(f.p.previewFilesMapAtom).get(f.id)?.some(item => item.filePath === ${q(file)} && item.previewOnly === false)
    })()`
    const diffContains = text => `(() => {
      const root = document.querySelector('.diff-scroll')
      if (!root) return false
      const content = node => [node.textContent || '', ...Array.from(node.querySelectorAll('*')).filter(element => element.shadowRoot).map(element => content(element.shadowRoot))].join('\\n')
      return content(root).includes(${q(text)})
    })()`
    const refreshDiff = () => evaluate(`(() => {
      const f = window.__fifoDiffFixture
      f.store.set(f.a.agentDiffRefreshVersionAtom, previous => new Map(previous).set(f.id, (previous.get(f.id) || 0) + 1))
      return true
    })()`)
    await openDiff(diffFile)
    await waitUntil(client, `${diffStaysOpen(diffFile)} && ${diffContains('FIFO_DIFF_BEFORE')} && !document.body.innerText.includes(${q(MESSAGE)})`, 10000)
    unlinkSync(diffFile); execFileSync('mkfifo', [diffFile], { timeout: 1000 })
    await refreshDiff()
    await waitUntil(client, `document.body.innerText.includes(${q(MESSAGE)}) && !document.querySelector('.diff-scroll') && ${diffStaysOpen(diffFile)}`, 10000)
    await delay(300)
    if (!await evaluate(diffStaysOpen(diffFile))) throw Error('failed diff refresh auto-closed the panel')
    outcomes.push({ method: 'diff-open-file-replaced-by-fifo-error-visible-panel-kept', ok: true })
    await checkHeartbeat(); result.fifo.heartbeatCount++
    unlinkSync(diffFile); writeFileSync(diffFile, 'FIFO_DIFF_RECOVERED\n')
    await refreshDiff()
    await waitUntil(client, `${diffContains('FIFO_DIFF_RECOVERED')} && !document.body.innerText.includes(${q(MESSAGE)}) && ${diffStaysOpen(diffFile)}`, 10000)
    outcomes.push({ method: 'diff-ordinary-file-recovery-clears-error-and-restores-content', ok: true })
    await checkHeartbeat(); result.fifo.heartbeatCount++
    const firstReadSpecial = join(path, 'harness.pipe')
    await openDiff(firstReadSpecial)
    await waitUntil(client, `document.body.innerText.includes(${q(MESSAGE)}) && !document.querySelector('.diff-scroll') && ${diffStaysOpen(firstReadSpecial)}`, 10000)
    await delay(300)
    if (!await evaluate(diffStaysOpen(firstReadSpecial))) throw Error('initial special-file diff was mistaken for an empty diff')
    outcomes.push({ method: 'diff-initial-special-file-error-visible-without-empty-close', ok: true })
    await checkHeartbeat(); result.fifo.heartbeatCount++
    // New-file watcher + active panels must remain live with the FIFO for a minute.
    for (let i = 0; i < 60; i++) { await checkHeartbeat(); result.fifo.heartbeatCount++; await delay(1000) }
    result.steps.push({ name: 'fifo-desktop-tree-preview-diff-attachments-search-heartbeat', ok: true })
  } finally {
    await evaluate('(()=>{const f=window.__fifoRendererFixture;if(f){f.store.set(f.a.agentStreamingStatesAtom,previous=>{const next=new Map(previous);if(f.previous)next.set(f.id,f.previous);else next.delete(f.id);return next});delete window.__fifoRendererFixture}return true})()').catch(() => {})
    await evaluate('delete window.__fifoDiffFixture;true').catch(() => {})
    await evaluate('window.__fifoUnsubscribe?.();delete window.__fifoUnsubscribe;true').catch(() => {})
    for (const file of ownedFiles) { try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error } }
    result.fifo.cleaned = ownedFiles.every(file => !existsSync(file))
    client.close()
  }
}
