import { afterEach, describe, expect, test } from 'bun:test'
import { parseHTML } from 'linkedom'
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { observePersonalTouchSelection, personalTouchPopoverPosition, usePersonalTouchPopover, usePersonalTouchAction, isPersonalTouchSelection } from './personal-touch-selection'

const saved = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element }
let stop: (() => void) | undefined
let reactRoot: Root | undefined
const pause = () => new Promise((resolve) => setTimeout(resolve, 330))
afterEach(() => {
  if (reactRoot) flushSync(() => reactRoot!.unmount())
  reactRoot = undefined
  stop?.()
  stop = undefined
  Object.assign(globalThis, saved)
})
function fixture(coarse = true) {
  const { window } = parseHTML('<html><body><div id="history"><p>history</p></div><div class="ProseMirror">composer</div><div data-selection-action-popover><button>quote</button></div></body></html>')
  const doc = window.document
  Object.assign(globalThis, { window, document: doc, Element: window.Element })
  Object.assign(window, { __PROMA_WEB_REMOTE__: true, matchMedia: () => ({ matches: coarse }) })
  const root = doc.querySelector('#history') as unknown as HTMLElement
  const node = root.firstChild!.firstChild!
  const selection = { anchorNode: node, focusNode: node, rangeCount: 1, isCollapsed: false }
  Object.assign(doc, { getSelection: () => selection })
  const counts = { captures: 0, clears: 0 }
  stop = observePersonalTouchSelection(root, () => counts.captures++, () => counts.clears++)
  const change = () => doc.dispatchEvent(new window.Event('selectionchange'))
  const pointer = (type: string, target: Element, pointerType = 'touch') => {
    const event = new window.Event(type, { bubbles: true })
    Object.assign(event, { pointerType })
    target.dispatchEvent(event)
  }
  return { root, doc, selection, counts, change, pointer }
}

describe('personal touch selection', () => {
  test('debounces handle changes and immediately hides collapsed selection', async () => {
    const f = fixture()
    f.change(); f.change(); f.change()
    expect(f.counts.captures).toBe(0)
    await pause()
    expect(f.counts.captures).toBe(1)
    f.selection.isCollapsed = true
    f.change()
    expect(f.counts.clears).toBe(1)
  })
  test('does not enter capture hot path for composer or selections outside history', async () => {
    const f = fixture()
    f.selection.anchorNode = f.doc.querySelector('.ProseMirror')!.firstChild! as unknown as ChildNode
    f.selection.focusNode = f.selection.anchorNode
    f.change()
    await pause()
    expect(f.counts).toEqual({ captures: 0, clears: 0 })
  })
  test('freezes candidate from action pointerdown until pointerup/click completes', async () => {
    const f = fixture()
    f.change(); await pause()
    const button = f.doc.querySelector('button')! as unknown as Element
    f.pointer('pointerdown', button)
    f.selection.isCollapsed = true
    f.change()
    expect(f.counts.clears).toBe(0)
    f.pointer('pointerup', button)
    expect(f.counts.clears).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.counts.clears).toBe(1)
  })
  test('desktop mouse ignores selectionchange; actual touch enables it even without coarse media', async () => {
    const f = fixture(false)
    f.pointer('pointerdown', f.root, 'mouse')
    f.change(); await pause()
    expect(f.counts.captures).toBe(0)
    f.pointer('pointerdown', f.root)
    f.pointer('pointercancel', f.root)
    f.change(); await pause()
    expect(f.counts.captures).toBe(1)
  })
  test('unmount cancels pending capture', async () => {
    const f = fixture()
    f.change(); stop!(); stop = undefined
    await pause()
    expect(f.counts.captures).toBe(0)
  })
  test('popover follows a lower range bottom even when anchor x/y remain unchanged', () => {
    const f = fixture()
    f.pointer('pointerdown', f.root, 'touch')
    let bottom = 300
    Object.assign(f.selection, { getRangeAt: () => ({ getBoundingClientRect: () => ({ bottom }) }) })
    const container = document.createElement('div')
    document.body.appendChild(container)
    function Probe(): React.ReactElement {
      const ref = React.useRef<HTMLDivElement | null>(null)
      const style = usePersonalTouchPopover(ref, 100, 100)
      return React.createElement('div', {
        ref: (node: HTMLDivElement | null): void => {
          ref.current = node
          if (node) node.getBoundingClientRect = () => ({ width: 280, height: 52 }) as DOMRect
        },
        style,
      })
    }
    Object.assign(window, { innerWidth: 390, innerHeight: 844 })
    reactRoot = createRoot(container)
    flushSync(() => reactRoot!.render(React.createElement(Probe)))
    expect((container.firstChild as HTMLElement).style.top).toBe('316px')
    bottom = 430
    flushSync(() => { f.change() })
    expect((container.firstChild as HTMLElement).style.top).toBe('446px')
    f.selection.isCollapsed = true
    flushSync(() => { f.change() })
    expect((container.firstChild as HTMLElement).style.top).toBe('446px')
  })
  test('mouse pointerdown on a touch popover restores mouse interaction before returning', () => {
    const f = fixture(false)
    const button = f.doc.querySelector('button')! as unknown as Element
    f.pointer('pointerdown', f.root, 'touch')
    expect(isPersonalTouchSelection()).toBe(true)
    f.pointer('pointerdown', button, 'mouse')
    expect(isPersonalTouchSelection()).toBe(false)
  })
  test('mouse pointerdown cancels a pending touch capture without a selectionchange', async () => {
    const f = fixture(false)
    f.pointer('pointerdown', f.root, 'touch')
    f.change()
    f.pointer('pointerdown', f.root, 'mouse')
    await pause()
    expect(f.counts.captures).toBe(0)
  })
  test('pending capture rechecks touch mode when coarse media changes without pointerdown', async () => {
    const f = fixture()
    f.pointer('pointerdown', f.root, 'mouse')
    f.change()
    Object.assign(window, { matchMedia: () => ({ matches: false }) })
    await pause()
    expect(f.counts.captures).toBe(0)
  })
  test('an observed mouse pointer wins over a coarse media query', () => {
    const f = fixture(true)
    f.pointer('pointerdown', f.root, 'mouse')
    expect(isPersonalTouchSelection()).toBe(false)
    f.pointer('pointerdown', f.root, 'touch')
    expect(isPersonalTouchSelection()).toBe(true)
  })
  test('a real mouse click is not swallowed after a cancelled touch on the action', () => {
    fixture(true)
    let runs = 0
    let handlers: ReturnType<typeof usePersonalTouchAction> | undefined
    function Probe(): null { handlers = usePersonalTouchAction(() => { runs++ }); return null }
    const container = document.createElement('div')
    document.body.appendChild(container)
    reactRoot = createRoot(container)
    flushSync(() => reactRoot!.render(React.createElement(Probe)))
    const ev = (pointerType: string, detail = 1) => ({ pointerType, pointerId: 1, clientX: 0, clientY: 0, detail, preventDefault() {} }) as never
    handlers!.onPointerDown(ev('touch'))
    handlers!.onPointerCancel(ev('touch'))
    handlers!.onClick(ev('touch'))
    expect(runs).toBe(0)
    handlers!.onPointerDown(ev('mouse'))
    handlers!.onClick(ev('mouse'))
    expect(runs).toBe(1)
  })
  test('positions below selection and clamps to visual viewport', () => {
    expect(personalTouchPopoverPosition(300, 280, 52, { left: 0, top: 0, width: 390, height: 844 })).toEqual({ left: 55, top: 316 })
    expect(personalTouchPopoverPosition(900, 280, 52, { left: 5, top: 30, width: 390, height: 500 })).toEqual({ left: 60, top: 466 })
  })
})
