// Selection regression: isolated fixture history only, never starts a model request.
export async function runQuote(harness, options, result, { delay, waitUntil, touchAt }) {
  if (process.env.PROMA_DEV_DATA_DIR_NAME !== '.proma-dev-fixture') throw new Error('quote suite requires isolated fixture')
  if (options.userAgent !== 'desktop') await harness.openSession('Fixture A / 置顶会话')
  else await harness.client.evaluate(`document.querySelector('[data-session-switch-id]')?.click()`)
  await harness.client.evaluate(`delete document.body.dataset.webRemoteSidebarOpen`)
  await delay(350)
  await waitUntil(harness.client, `Boolean(document.querySelector('[data-message-role="assistant"]'))`, 15_000)
  await harness.client.evaluate(`(() => {
    const m=[...document.querySelectorAll('[data-message-role="assistant"]')].at(-1);
    const p=m.querySelector('p')||m;m.dataset.quoteProbe='true';p.scrollIntoView({block:'center'});
    window.__quoteEvents=[];for(const name of ['pointerdown','pointerup','pointercancel','selectionchange'])document.addEventListener(name,e=>window.__quoteEvents.push({type:e.type,pointerType:e.pointerType||null,target:e.target?.tagName}),{capture:true});
    return true;
  })()`)
  await harness.client.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.focus();window.getSelection().selectAllChildren(e);document.execCommand('delete');e.blur();return true})()`)
  await delay(500)
  const point = await harness.client.evaluate(`(() => {const m=document.querySelector('[data-quote-probe]');const w=document.createTreeWalker(m,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(n.textContent.includes('fixture')){window.__quoteText=n;break}}if(!window.__quoteText)throw Error('fixture text not found');const r=document.createRange();r.setStart(window.__quoteText,0);r.setEnd(window.__quoteText,7);const b=r.getBoundingClientRect();return {x:b.left+10,y:b.top+b.height/2}})()`)
  if (options.userAgent !== 'desktop') {
    await harness.client.command('Input.dispatchTouchEvent', { type:'touchStart',touchPoints:[{x:point.x,y:point.y,radiusX:1,radiusY:1,force:1,id:1}] })
    await delay(850)
    await harness.client.command('Input.dispatchTouchEvent', { type:'touchEnd',touchPoints:[] })
    await delay(450)
  }
  result.quote = { longPress: await harness.client.evaluate(`({selected:window.getSelection()?.toString()||'',popover:!!document.querySelector('[data-selection-action-popover]'),events:window.__quoteEvents.slice()})`) }
  // Browser handles modify Selection without pointerup on the history root. Reproduce that
  // deterministic part separately; a headless Chromium long press is NOT iOS Safari's native UI.
  await harness.client.evaluate(`(() => {window.getSelection()?.removeAllRanges();document.activeElement?.blur();const r=document.createRange();r.setStart(window.__quoteText,0);r.setEnd(window.__quoteText,7);const s=window.getSelection();s.addRange(r);if(${options.userAgent === 'desktop'}){const m=document.querySelector('[data-quote-probe]');m.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'mouse'}));m.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerType:'mouse'}));}return true})()`)
  await waitUntil(harness.client, `Boolean(document.querySelector('[data-selection-action-popover]'))`, 4000)
  result.steps.push({name:'quote-selectionchange-popover',ok:true})
  result.quote.geometry = await harness.client.evaluate(`(() => {const b=document.querySelector('[data-selection-action-popover]').getBoundingClientRect();const r=window.getSelection().getRangeAt(0).getBoundingClientRect();return {popover:{x:b.x,y:b.y,width:b.width,height:b.height},range:{x:r.x,y:r.y,width:r.width,height:r.height},inViewport:b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight,overlap:b.left<r.right&&b.right>r.left&&b.top<r.bottom&&b.bottom>r.top,buttonHeight:document.querySelector('[data-selection-action-popover] button').getBoundingClientRect().height}})()`)
  if (!result.quote.geometry.inViewport || result.quote.geometry.overlap || (options.userAgent !== 'desktop' && result.quote.geometry.buttonHeight < 40)) throw new Error(`quote geometry invalid: ${JSON.stringify(result.quote.geometry)}`)
  // Expand the range, like dragging a native handle; no pointerup is dispatched.
  await harness.client.evaluate(`(() => {window.getSelection().getRangeAt(0).setEnd(window.__quoteText,15);document.dispatchEvent(new Event('selectionchange'));return true})()`)
  if (options.userAgent === 'desktop') await harness.client.evaluate(`document.querySelector('[data-quote-probe]').dispatchEvent(new KeyboardEvent('keyup',{key:'Shift',bubbles:true}))`)
  await delay(550)
  const button = await harness.client.evaluate(`(() => {const b=document.querySelector('[data-selection-action-popover] button');const r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,hit:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.outerHTML.slice(0,250)}})()`)
  result.quote.button=button
  if (options.userAgent === 'desktop') {
    await harness.client.command('Input.dispatchMouseEvent',{type:'mousePressed',x:button.x,y:button.y,button:'left',clickCount:1})
    await harness.client.command('Input.dispatchMouseEvent',{type:'mouseReleased',x:button.x,y:button.y,button:'left',clickCount:1})
  } else {
    await harness.client.command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:button.x,y:button.y,radiusX:1,radiusY:1,force:1,id:1}]})
    // Model native menu dismissal collapsing Selection before the touch action completes.
    await harness.client.evaluate(`window.getSelection().removeAllRanges()`)
    await delay(50)
    await harness.client.command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    result.quote.collapsedDuringAction = true
  }
  await waitUntil(harness.client, `Boolean(document.querySelector('[data-input-mode="agent"] [data-mention-quote]'))`,4000)
  result.quote.composer = await harness.client.evaluate(`(() => {const chip=document.querySelector('[data-input-mode="agent"] [data-mention-quote]');const r=chip?.getBoundingClientRect();return {payload:chip?.getAttribute('data-mention-quote'),text:chip?.textContent,visible:!!r&&r.width>0&&r.top>=0&&r.bottom<=innerHeight,focused:!!document.activeElement?.closest('.ProseMirror'),selectionCleared:!window.getSelection()?.toString()}})()`)
  const payload = result.quote.composer.payload
  if (!payload) throw new Error(`quote chip missing payload: ${JSON.stringify(result.quote.composer)}`)
  const decoded = JSON.parse(decodeURIComponent(payload))
  result.quote.pendingQuote = decoded
  if (decoded.text !== 'fixture 会话已就绪，可' || !result.quote.composer.visible || !result.quote.composer.selectionCleared || (options.userAgent !== 'desktop' && result.quote.composer.focused)) throw new Error(`quote chip invalid: ${JSON.stringify(result.quote.composer)} decoded=${JSON.stringify(decoded)}`)
  result.quote.send = 'Not sent: verified serialized pending quote payload; no model request.'
  result.screenshots.push(await harness.screenshot(`quote-${options.userAgent}-chip`))
  // Native DOM edit command exercises the editor deletion transaction; Backspace alone
  // is not reliable in Chromium with a mobile UA (no OS soft-keyboard exists here).
  await harness.client.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.focus();window.getSelection().selectAllChildren(e);return true})()`)
  await delay(350)
  await harness.client.evaluate(`document.execCommand('delete')`)
  await harness.client.command('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
  await harness.client.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
  await waitUntil(harness.client, `!document.querySelector('[data-input-mode="agent"] [data-mention-quote]')`,4000)
  result.steps.push({name:'quote-touch-chip-content-visible-removable-no-keyboard',ok:true})
  await harness.client.evaluate(`document.activeElement?.blur()`)
  // Keep the original source text and DOM flags intact after limit/exclusion probes.
  const selectProbe = async (kind) => {
    await harness.client.evaluate(`(() => {const n=window.__quoteText;const m=document.querySelector('[data-quote-probe]');window.getSelection().removeAllRanges();m.removeAttribute('data-agent-live');m.removeAttribute('data-agent-history-selection-excluded');if(${JSON.stringify(kind)}==='live')m.dataset.agentLive='true';if(${JSON.stringify(kind)}==='excluded')m.dataset.agentHistorySelectionExcluded='true';if(${JSON.stringify(kind)}==='cap'){window.__quoteOriginal=n.data;n.data='界'.repeat(2105)}const r=document.createRange();r.selectNodeContents(n);window.getSelection().addRange(r);if(${options.userAgent === 'desktop'}){m.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'mouse'}));m.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerType:'mouse'}));}return true})()`)
    await delay(550)
  }
  for (const kind of ['live','excluded']) {
    await selectProbe(kind)
    if (await harness.client.evaluate(`!!document.querySelector('[data-selection-action-popover]')`)) throw new Error(`quote accepted ${kind} content`)
  }
  await selectProbe('normal')
  await waitUntil(harness.client, `!!document.querySelector('[data-selection-action-popover]')`,4000)
  await harness.client.evaluate(`window.getSelection().removeAllRanges();${options.userAgent === 'desktop' ? "document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'mouse'}))" : ''}`)
  await waitUntil(harness.client, `!document.querySelector('[data-selection-action-popover]')`,4000)
  result.steps.push({name:'quote-collapse-live-excluded',ok:true})
  // The cap is an existing shared capture rule, checked without sending a model request.
  if (options.userAgent !== 'desktop') {
    try {
      await selectProbe('cap')
      await waitUntil(harness.client, `!!document.querySelector('[data-selection-action-popover]')`,4000)
      const capButton = await harness.client.evaluate(`(() => {const r=document.querySelector('[data-selection-action-popover] button').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`)
      await touchAt(harness.client,capButton.x,capButton.y)
      const capped = await waitUntil(harness.client, `(() => {const p=document.querySelector('[data-input-mode="agent"] [data-mention-quote]')?.getAttribute('data-mention-quote');return p&&JSON.parse(decodeURIComponent(p)).text.length===2000})()`,4000)
      result.quote.cap2000 = !!capped
      await harness.client.evaluate(`(() => {const e=document.querySelector('[data-input-mode="agent"] .ProseMirror');e.focus();window.getSelection().selectAllChildren(e);return true})()`)
      await delay(350)
      await harness.client.evaluate(`document.execCommand('delete')`)
      await waitUntil(harness.client, `!document.querySelector('[data-input-mode="agent"] [data-mention-quote]')`,4000)
    } finally {
      await harness.client.evaluate(`(() => {if(window.__quoteOriginal){window.__quoteText.data=window.__quoteOriginal;delete window.__quoteOriginal}window.getSelection().removeAllRanges();return true})()`)
    }
    result.steps.push({name:'quote-cap-2000',ok:true})
  }

}
