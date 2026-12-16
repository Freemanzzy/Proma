/** Fixture-only link/paste/directory regression; never sends a provider request or opens a website. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const q = JSON.stringify
const MARKER = 'link-dir-preview-ordinary-file'

export async function runLinkDir(harness, options, result, { delay, waitUntil }) {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture') throw Error('link-dir requires isolated fixture')
  const root = join(homedir(), '.proma-dev-fixture')
  const client = harness.client
  const api = (name, args = []) => client.evaluate(`window.electronAPI[${q(name)}](...${q(args)})`)
  const step = name => result.steps.push({ name, ok: true })
  const session = await harness.createHarnessSessionRaw(`Web Remote Harness Links ${Date.now()}`, 'fixture-a')
  const path = await api('getAgentSessionPath', [session.workspaceId, session.id])
  if (!harness.getCreatedSessionIds().has(session.id) || typeof path !== 'string' || !path.startsWith(root + '/') || !path.endsWith('/' + session.id)) throw Error('unsafe fixture session')
  const historyPath = join(root, 'agent-sessions', `${session.id}.jsonl`)
  if (existsSync(historyPath) && readFileSync(historyPath, 'utf8').trim()) throw Error('new fixture already has messages')
  mkdirSync(path, { recursive: true })
  const file = join(path, 'PERSONAL.md')
  const directory = join(path, 'preview-directory.docx')
  writeFileSync(file, MARKER)
  mkdirSync(directory)
  const text = [
    '[PERSONAL.md](<http://PERSONAL.md>)',
    '[missing-result.md](<http://missing-result.md>)',
    '[proma.cool](<https://proma.cool>)',
    '[https://example.com/preview。](<https://example.com/preview。>)',
    `[${directory}](<${directory}>)`,
  ].join('\n\n')
  appendFileSync(historyPath, JSON.stringify({ type: 'assistant', uuid: `link-dir-${session.id}`, message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n')
  const logPath = join(root, 'logs', 'main.log')
  let logOffset = 0
  let desktop
  try {
    await harness.navigate('/app/')
    if (options.userAgent === 'desktop') {
      await waitUntil(client, `!!document.querySelector('[data-session-switch-id="${session.id}"]')`, 10_000)
      await client.evaluate(`document.querySelector('[data-session-switch-id="${session.id}"]').click();true`)
    } else await harness.openSession(session.title)
    await client.evaluate('delete document.body.dataset.webRemoteSidebarOpen')
    await waitUntil(client, `!![...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent.includes('PERSONAL.md'))`, 15_000)
    logOffset = existsSync(logPath) ? readFileSync(logPath).length : 0
    await client.evaluate(`(() => {window.__linkDirOriginalExternal=window.electronAPI.openExternal;window.__linkDirOpened=[];window.electronAPI.openExternal=async u=>{window.__linkDirOpened.push(u)};return true})()`)
    const displayed = await client.evaluate(`(() => {
      const m=[...document.querySelectorAll('[data-message-role="assistant"]')].find(m=>m.textContent.includes('missing-result.md'))
      const links=[...m.querySelectorAll('a')].map(a=>({text:a.textContent,href:a.getAttribute('href')}))
      return { links, text:m.textContent, missingIsLink:!![...m.querySelectorAll('a,button')].find(a=>a.textContent==='missing-result.md') }
    })()`)
    if (displayed.missingIsLink || displayed.links.some(l => /PERSONAL|missing-result/.test(l.href || ''))) throw Error('pseudo URL still clickable as web link')
    if (!displayed.text.includes('https://example.com/preview。')) throw Error('display text punctuation lost')
    step('history-filename-chip-and-missing-file-plain-text')
    await client.evaluate(`(() => {for(const a of document.querySelectorAll('[data-message-role="assistant"] a')) a.click();return true})()`)
    const opened = await client.evaluate('window.__linkDirOpened')
    if (q(opened) !== q(['https://proma.cool', 'https://example.com/preview'])) throw Error(`unexpected external targets ${q(opened)}`)
    result.linkDir = { displayed, opened }
    step('real-link-preserved-and-full-width-punctuation-stripped-at-open')
    await client.evaluate(`(() => {const b=[...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent.includes('PERSONAL.md'));b.click();return true})()`)
    try {
      await waitUntil(client, `(() => {const content = n => [n.textContent||'', ...[...n.querySelectorAll('*')].filter(e=>e.shadowRoot).map(e=>content(e.shadowRoot))].join('\\n');return content(document.body).includes(${q(MARKER)})})()`, 10_000)
    } catch (error) {
      result.linkDir.previewFailure = await client.evaluate(`({body:document.body.innerText, frames:[...document.querySelectorAll('iframe')].map(f=>({src:f.src,text:f.contentDocument?.body?.textContent})),buttons:[...document.querySelectorAll('button')].filter(b=>b.textContent.includes('PERSONAL.md')).map(b=>({text:b.textContent,title:b.title}))})`)
      result.screenshots.push(await harness.screenshot(`link-dir-preview-failure-${options.userAgent}`))
      throw error
    }
    if ((await client.evaluate('window.__linkDirOpened.length')) !== 2) throw Error('file chip opened external URL')
    step('filename-chip-click-opens-local-file-preview')
    const access = { sessionId: session.id, workspaceSlug: 'fixture-a' }
    for (const [method, args] of [
      ['resolveAndReadFile', [directory, access]], ['preparePdfPreview', [directory, access]], ['officeToHtml', [directory, access]],
    ]) if (await api(method, args) !== null) throw Error(`${method} directory not null`)
    if (q(await api('getDiffContents', [{ dirPath: path, filePath: 'preview-directory.docx', sessionId: session.id }])) !== q({ oldContent: '', newContent: '' })) throw Error('directory diff not empty')
    if (await api('getUntrackedContent', [{ dirPath: path, filePath: 'preview-directory.docx', sessionId: session.id }]) !== '') throw Error('directory untracked not empty')
    step('authorized-directory-preview-and-diff-IPC-return-empty-without-error')
    // Plain-text mode is the default on the built Web Remote page. Verify real paste handling.
    await waitUntil(client, `!!document.querySelector('[data-input-mode="agent"] .ProseMirror')`, 5000)
    const paste = async target => {
      await target.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.editor.commands.clearContent();const d=new DataTransfer();d.setData('text/plain','PERSONAL.md proma.cool');d.setData('text/html','<p><a href="http://PERSONAL.md">PERSONAL.md</a> <a href="https://proma.cool">proma.cool</a></p>');e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));return true})()`)
      await delay(400)
      return target.evaluate(`(()=>{const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');return {text:e.textContent,html:e.innerHTML,links:[...e.querySelectorAll('a')].map(a=>a.getAttribute('href'))}})()`)
    }
    result.linkDir.plainPaste = await paste(client)
    if (result.linkDir.plainPaste.text !== 'PERSONAL.md proma.cool' || result.linkDir.plainPaste.links.length) throw Error('plain text paste changed or acquired links')
    step('plain-text-paste-does-not-create-filename-web-link')
    await client.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.editor.commands.clearContent();e.blur();return true})()`)
    if (options.userAgent === 'desktop') {
      // Exercise the actual Electron dev editor with its in-memory preference only.
      const port = process.env.PROMA_DEV_REMOTE_DEBUGGING_PORT
      if (!/^\d{4,5}$/.test(port || '')) throw Error('desktop rich paste requires explicit dev CDP port')
      const targets = await (await fetch(`http://localhost:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json()
      const target = targets.find(t => t.type === 'page' && t.url.includes(':5173'))
      if (!target?.webSocketDebuggerUrl) throw Error('dev Electron renderer not found')
      desktop = new client.constructor(target.webSocketDebuggerUrl)
      await desktop.connect()
      await desktop.evaluate(`(async () => {const source=await fetch('/hooks/useGlobalAgentListeners.ts').then(r=>r.text());const url=source.match(/from ["']([^"']*jotai\\.js[^"']*)["']/)?.[1];if(!url)throw Error('Jotai module not found');const j=await import(url);const p=await import('/atoms/ui-preferences.ts');window.__linkDirPreferences={store:j.getDefaultStore(),atom:p.richTextRenderingEnabledAtom};window.__linkDirPreferences.previous=window.__linkDirPreferences.store.get(window.__linkDirPreferences.atom);window.__linkDirPreferences.store.set(window.__linkDirPreferences.atom,true);return true})()`)
      await waitUntil(desktop, `!!document.querySelector('[data-session-switch-id="${session.id}"]')`, 10_000)
      await desktop.evaluate(`document.querySelector('[data-session-switch-id="${session.id}"]').click();true`)
      await delay(500)
      result.linkDir.richPaste = await paste(desktop)
      if (result.linkDir.richPaste.text !== 'PERSONAL.md proma.cool' || q(result.linkDir.richPaste.links) !== q(['https://proma.cool'])) throw Error(`rich paste did not preserve only real link ${q(result.linkDir.richPaste)}`)
      step('electron-rich-paste-unwraps-filename-and-preserves-real-link')
    }
    await delay(400)
    const newLog = existsSync(logPath) ? readFileSync(logPath).subarray(logOffset).toString() : ''
    result.linkDir.newMainErrors = newLog.split('\n').filter(l => /\[(ERROR|FATAL)\]/.test(l))
    if (result.linkDir.newMainErrors.length) throw Error('unexpected new main ERROR/FATAL')
    result.screenshots.push(await harness.screenshot(`link-dir-${options.userAgent}`))
    step('no-new-main-ERROR-or-FATAL')
  } finally {
    await client.evaluate(`(() => {if(window.__linkDirOriginalExternal)window.electronAPI.openExternal=window.__linkDirOriginalExternal;delete window.__linkDirOriginalExternal;delete window.__linkDirOpened;return true})()`).catch(() => {})
    if (desktop) {
      await desktop.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');if(e){e.editor.commands.clearContent();e.blur()}const p=window.__linkDirPreferences;if(p)p.store.set(p.atom,p.previous);delete window.__linkDirPreferences;return true})()`).catch(() => {})
      desktop.close()
    }
    // Only files created in the just-created harness session are removed here.
    rmSync(file, { force: true }); rmSync(directory, { recursive: true, force: true })
  }
}
