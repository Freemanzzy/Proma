/** Fixture-only link/paste/directory regression; never sends a provider request or opens a website. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const q = JSON.stringify
const MARKER = 'link-dir-preview-ordinary-file'

function previewPdf() {
  const stream = 'BT /F1 12 Tf 30 100 Td (FILE_URL_PREVIEW) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  return pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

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
  const pdf = join(path, 'Katy Cole 发票.pdf')
  const image = join(path, 'preview image.png')
  const html = join(path, 'preview page.html')
  const deniedRoot = mkdtempSync(join(tmpdir(), 'proma-link-denied-'))
  const denied = join(deniedRoot, 'not-authorized.pdf')
  writeFileSync(pdf, previewPdf())
  writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAANklEQVRIie3WuQkAQAwDwem/aV0VhgsWnAuMnjVOTwJ6kVy0gqaqWG2qwVmTKaoQeAkdfU3XDzLD/C7nwdQVAAAAAElFTkSuQmCC', 'base64'))
  writeFileSync(html, '<!doctype html><html><body>FILE_URL_HTML_PREVIEW</body></html>')
  writeFileSync(denied, previewPdf())
  const text = [
    '[PERSONAL.md](<http://PERSONAL.md>)',
    '[install-result-x.md](<http://install-result-x.md>)',
    '[proma.cool](<https://proma.cool>)',
    '[https://example.com/preview。](<https://example.com/preview。>)',
    '[docs.rs](<https://docs.rs>)',
    '[bun.sh](<https://bun.sh>)',
    '[get.md](<https://get.md>)',
    `[${directory}](<${directory}>)`,
    `[查看 PDF 合并发票](<${pathToFileURL(pdf).href}?download=1#page=1>)`,
    `[查看本地图片](<${pathToFileURL(image).href.replace('file:///', 'file://localhost/')}>)`,
    `[查看 HTML 页面](<${pathToFileURL(html).href}>)`,
    `[查看 Markdown 文档](<${pathToFileURL(file).href}>)`,
    `[普通绝对路径说明](<${file}>)`,
    `[未授权 PDF 链接](<${pathToFileURL(denied).href}>)`,
    '[远程 file URL](<file://remote.invalid/share/invoice.pdf>)',
  ].join('\n\n')
  appendFileSync(historyPath, JSON.stringify({ type: 'assistant', uuid: `link-dir-${session.id}`, message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n')
  const externalTargets = ['http://install-result-x.md', 'https://proma.cool', 'https://example.com/preview', 'https://docs.rs', 'https://bun.sh', 'https://get.md']
  const pasteText = 'PERSONAL.md proma.cool docs.rs bun.sh get.md install-result-x.md'
  const pasteHrefs = ['http://PERSONAL.md', 'https://proma.cool', 'https://docs.rs', 'https://bun.sh', 'https://get.md', 'https://install-result-x.md']
  const pasteHtml = '<p>' + pasteText.split(' ').map((text,index) => `<a href="${pasteHrefs[index]}">${text}</a>`).join(' ') + '</p>'
  const logPath = join(root, 'logs', 'main.log')
  let logOffset = 0
  let desktop
  try {
    logOffset = existsSync(logPath) ? readFileSync(logPath).length : 0
    await harness.navigate('/app/')
    if (options.userAgent === 'desktop') {
      await waitUntil(client, `!!document.querySelector('[data-session-switch-id="${session.id}"]')`, 10_000)
      await client.evaluate(`document.querySelector('[data-session-switch-id="${session.id}"]').click();true`)
    } else await harness.openSession(session.title)
    await client.evaluate('delete document.body.dataset.webRemoteSidebarOpen')
    await waitUntil(client, `!![...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent.includes('PERSONAL.md'))`, 15_000)
    await client.evaluate(`(() => {window.__linkDirOriginalExternal=window.electronAPI.openExternal;window.__linkDirOpened=[];window.electronAPI.openExternal=async u=>{window.__linkDirOpened.push(u)};return true})()`)
    const displayed = await client.evaluate(`(() => {
      const m=[...document.querySelectorAll('[data-message-role="assistant"]')].find(m=>m.textContent.includes('install-result-x.md'))
      const links=[...m.querySelectorAll('a')].map(a=>({text:a.textContent,href:a.getAttribute('href')}))
      return { links, text:m.textContent, missingIsLink:!![...m.querySelectorAll('a,button')].find(a=>a.textContent==='install-result-x.md') }
    })()`)
    if (!displayed.missingIsLink || displayed.links.some(l => /PERSONAL/.test(l.href || ''))) throw Error('candidate link did not use local-file existence to select chip vs external link')
    if (!externalTargets.every(href => displayed.links.some(link => link.href === href))) throw Error('real DNS or missing filename link was lost')
    if (!displayed.text.includes('https://example.com/preview。')) throw Error('display text punctuation lost')
    step('history-local-existing-file-chip-and-real-DNS-missing-filename-external-links')
    await client.evaluate(`(() => {for(const a of document.querySelectorAll('[data-message-role="assistant"] a')) a.click();return true})()`)
    const opened = await client.evaluate('window.__linkDirOpened')
    if (q(opened) !== q(externalTargets)) throw Error(`unexpected external targets ${q(opened)}`)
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
    if ((await client.evaluate('window.__linkDirOpened.length')) !== externalTargets.length) throw Error('file chip opened external URL')
    step('filename-chip-click-opens-local-file-preview')
    const fileLabels = ['查看 PDF 合并发票', '查看本地图片', '查看 HTML 页面', '查看 Markdown 文档', '普通绝对路径说明']
    await waitUntil(client, `(${q(fileLabels)}).every(label=>[...document.querySelectorAll('[data-message-role="assistant"] button')].some(b=>b.textContent===label))`, 10_000)
    const degradation = await client.evaluate(`(() => {
      const root=[...document.querySelectorAll('[data-message-role="assistant"]')].find(m=>m.textContent.includes('未授权 PDF 链接'))
      return { unauthorizedIsClickable:[...root.querySelectorAll('a,button')].some(a=>['未授权 PDF 链接','远程 file URL'].includes(a.textContent)), rawFileAnchor:!!root.querySelector('a[href^="file:"]'), text:root.textContent }
    })()`)
    if (degradation.unauthorizedIsClickable || degradation.rawFileAnchor) throw Error('rejected file URL did not degrade to text')
    result.linkDir.fileUrls = { degradation, previews: [] }
    step('file-URL-descriptive-labels-preserved-and-unauthorized-remote-links-plain')
    const beforeLocation = await client.evaluate('location.href')
    for (const [label, condition] of [
      ['查看 PDF 合并发票', `!!document.querySelector('[data-testid="web-remote-pdf-preview"] canvas[aria-label="PDF 第 1 页"]')`],
      ['查看本地图片', `(()=>{const i=[...document.querySelectorAll('img')].find(i=>i.alt===${q('preview image.png')});return i?.complete&&i.naturalWidth>0})()`],
      ['查看 HTML 页面', `!!document.querySelector('[data-testid="web-remote-html-source-notice"]')`],
      ['查看 Markdown 文档', `document.body.textContent.includes(${q(MARKER)})`],
      ['普通绝对路径说明', `document.body.textContent.includes(${q(MARKER)})`],
    ]) {
      await client.evaluate(`(()=>{const b=[...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent===${q(label)});if(!b)throw Error('file URL label missing');b.click();return true})()`)
      await waitUntil(client, condition, 30_000)
      if (label === '查看 HTML 页面') {
        await waitUntil(client, `(() => {const content=n=>[n.textContent||'',...[...n.querySelectorAll('*')].filter(e=>e.shadowRoot).map(e=>content(e.shadowRoot))].join('\\n');return content(document.body).includes('FILE_URL_HTML_PREVIEW')})()`, 10_000)
        if (await client.evaluate(`!!document.querySelector('iframe[title="preview page.html 渲染预览"]')`)) throw Error('Web Remote HTML unexpectedly used desktop protocol iframe')
        result.linkDir.fileUrls.htmlMode = 'explicit-source-fallback'
      }
      if (await client.evaluate('location.href') !== beforeLocation || await client.evaluate('window.__linkDirOpened.length') !== externalTargets.length) throw Error('local file link navigated or opened externally')
      result.linkDir.fileUrls.previews.push(label)
    }
    step('file-URL-PDF-image-HTML-Markdown-clicks-open-preview-without-navigation')
    if (options.userAgent === 'desktop') {
      await client.evaluate(`(()=>{const b=[...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent==='查看 PDF 合并发票');b.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:200,button:2}));return true})()`)
      await waitUntil(client, `!![...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.includes('在文件管理器中显示'))`, 5000)
      await client.command('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape' })
      await client.command('Input.dispatchKeyEvent', { type:'keyUp', key:'Escape', code:'Escape' })
      step('descriptive-file-link-retains-Finder-context-menu')
    }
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
      await target.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.editor.commands.clearContent();const d=new DataTransfer();d.setData('text/plain',${q(pasteText)});d.setData('text/html',${q(pasteHtml)});e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));return true})()`)
      await delay(400)
      return target.evaluate(`(()=>{const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');return {text:e.textContent,html:e.innerHTML,links:[...e.querySelectorAll('a')].map(a=>a.getAttribute('href'))}})()`)
    }
    result.linkDir.plainPaste = await paste(client)
    if (result.linkDir.plainPaste.text !== pasteText || result.linkDir.plainPaste.links.length) throw Error('plain text paste changed or acquired links')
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
      if (result.linkDir.richPaste.text !== pasteText || q(result.linkDir.richPaste.links) !== q(pasteHrefs)) throw Error(`rich paste did not preserve source hrefs ${q(result.linkDir.richPaste)}`)
      step('electron-rich-paste-preserves-all-source-hrefs-including-filename-domains')
      const nativeLocation = await desktop.evaluate('location.href')
      result.linkDir.fileUrls.nativePreviews = []
      for (const [label, condition] of [
        ['查看 PDF 合并发票', `!![...document.querySelectorAll('iframe')].find(f=>f.title===${q('Katy Cole 发票.pdf')} && f.src.startsWith('proma-file:'))`],
        ['查看本地图片', `(()=>{const i=[...document.querySelectorAll('img')].find(i=>i.alt===${q('preview image.png')});return i?.complete&&i.naturalWidth>0})()`],
        ['查看 HTML 页面', `!![...document.querySelectorAll('iframe')].find(f=>f.title===${q('preview page.html 渲染预览')} && f.src.startsWith('proma-file:') && f.getAttribute('sandbox')==='allow-scripts allow-forms')`],
        ['查看 Markdown 文档', `document.body.textContent.includes(${q(MARKER)})`],
      ]) {
        await desktop.evaluate(`(()=>{const b=[...document.querySelectorAll('[data-message-role="assistant"] button')].find(b=>b.textContent===${q(label)});if(!b)throw Error('native file link missing');b.click();return true})()`)
        await waitUntil(desktop, condition, 15_000)
        if (await desktop.evaluate('location.href') !== nativeLocation) throw Error('native file URL navigated main window')
        result.linkDir.fileUrls.nativePreviews.push(label)
      }
      step('native-Electron-file-URL-PDF-image-HTML-Markdown-previews')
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
    for (const owned of [file, pdf, image, html]) rmSync(owned, { force: true })
    rmSync(directory, { recursive: true, force: true }); rmSync(deniedRoot, { recursive: true, force: true })
  }
}
