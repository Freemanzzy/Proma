import * as React from 'react'

const POPOVER = '[data-selection-action-popover]'
const INPUT = '.ProseMirror, [data-input-mode], input, textarea'
export const PERSONAL_TOUCH_SELECTION_DELAY = 300
/** undefined until a real pointer event is seen; the coarse media query is only a fallback. */
let touchInteraction: boolean | undefined

/** Mouse-only desktop/Web Remote keeps the upstream selection and focus behaviour. */
export function isPersonalTouchSelection(): boolean {
  if (touchInteraction !== undefined) return touchInteraction
  return (typeof window !== 'undefined'
    && Boolean((window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__)
    && window.matchMedia('(pointer: coarse)').matches)
}

export function personalTouchPopoverPosition(
  anchorBottom: number, width: number, height: number,
  viewport: { left: number; top: number; width: number; height: number },
): { left: number; top: number } {
  const padding = 12
  return {
    left: viewport.left + Math.max(padding, (viewport.width - width) / 2),
    top: Math.max(viewport.top + padding, Math.min(anchorBottom + 16, viewport.top + viewport.height - height - padding)),
  }
}

/** Native handle changes don't produce pointerup on the history root. Filter before
 * the debounced Range read, and freeze the candidate while its action is touched. */
export function observePersonalTouchSelection(
  root: HTMLElement,
  capture: () => void,
  clear: () => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  let actionTouch = false
  let owned = false
  const schedule = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => { if (!actionTouch && isPersonalTouchSelection()) capture() }, PERSONAL_TOUCH_SELECTION_DELAY)
  }
  const onSelectionChange = (): void => {
    if (!isPersonalTouchSelection() || actionTouch) return
    const selection = document.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      if (owned) { owned = false; clearTimeout(timer); clear() }
      return
    }
    const start = selection.anchorNode
    const end = selection.focusNode
    const element = start instanceof Element ? start : start?.parentElement
    if (!start || !end || !root.contains(start) || !root.contains(end) || element?.closest(`${INPUT}, ${POPOVER}`)) {
      if (owned) { owned = false; clearTimeout(timer); clear() }
      return
    }
    owned = true
    schedule()
  }
  const onPointerDown = (event: PointerEvent): void => {
    touchInteraction = event.pointerType === 'touch'
    if (!touchInteraction) { clearTimeout(timer); actionTouch = false }
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest(POPOVER) && isPersonalTouchSelection()) {
      actionTouch = true
      clearTimeout(timer)
      return
    }
  }
  const release = (): void => {
    if (!actionTouch) return
    // click follows pointerup; don't clear the stored candidate between the two.
    clearTimeout(releaseTimer)
    releaseTimer = setTimeout(() => { actionTouch = false; onSelectionChange() }, 0)
  }
  document.addEventListener('selectionchange', onSelectionChange)
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointerup', release, true)
  document.addEventListener('pointercancel', release, true)
  root.addEventListener('scroll', onSelectionChange, true)
  return () => {
    clearTimeout(timer)
    clearTimeout(releaseTimer)
    document.removeEventListener('selectionchange', onSelectionChange)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointerup', release, true)
    document.removeEventListener('pointercancel', release, true)
    root.removeEventListener('scroll', onSelectionChange, true)
  }
}

export function usePersonalTouchSelection(
  rootRef: React.RefObject<HTMLElement>, capture: () => void, clear: () => void,
): void {
  React.useEffect(() => {
    const root = rootRef.current
    return root ? observePersonalTouchSelection(root, capture, clear) : undefined
  }, [rootRef, capture, clear])
}

/** Keep native selection UI above the range; our touch actions sit below it. */
export function usePersonalTouchPopover(
  ref: React.RefObject<HTMLDivElement>, x: number, y: number,
): React.CSSProperties | undefined {
  const [style, setStyle] = React.useState<React.CSSProperties>()
  React.useLayoutEffect(() => {
    if (!isPersonalTouchSelection()) { setStyle(undefined); return }
    const update = (): void => {
      const box = ref.current?.getBoundingClientRect()
      if (!box) return
      const selection = document.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null
      const vv = window.visualViewport
      const viewport = { left: vv?.offsetLeft ?? 0, top: vv?.offsetTop ?? 0, width: vv?.width ?? window.innerWidth, height: vv?.height ?? window.innerHeight }
      setStyle({ ...personalTouchPopoverPosition(range?.bottom ?? y, box.width, box.height, viewport), transform: 'none', maxWidth: viewport.width - 24 })
    }
    const onSelectionChange = (): void => {
      const selection = document.getSelection()
      // Native-menu dismissal during a touch action must not move its button.
      if (selection?.rangeCount && !selection.isCollapsed) update()
    }
    update()
    document.addEventListener('selectionchange', onSelectionChange)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [ref, x, y])
  return style
}

/** Activate on touch release, before a native selection collapse can clear the
 * candidate. Cancel drags and suppress the browser's following compatibility click. */
export function usePersonalTouchAction(action?: () => void | Promise<void>): {
  onPointerDown: React.PointerEventHandler<HTMLButtonElement>
  onPointerUp: React.PointerEventHandler<HTMLButtonElement>
  onPointerCancel: React.PointerEventHandler<HTMLButtonElement>
  onClick: React.MouseEventHandler<HTMLButtonElement>
} {
  const start = React.useRef<{ id: number; x: number; y: number } | null>(null)
  const suppressUntil = React.useRef(0)
  return {
    onPointerDown: (event) => {
      // A real mouse/pen press must never be swallowed by a previous touch's compatibility-click guard.
      if (event.pointerType !== 'touch') { suppressUntil.current = 0; return }
      event.preventDefault()
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
    },
    onPointerUp: (event) => {
      if (event.pointerType !== 'touch') return
      const point = start.current
      start.current = null
      suppressUntil.current = Date.now() + 700
      if (!point || point.id !== event.pointerId || Math.hypot(point.x - event.clientX, point.y - event.clientY) > 12) return
      event.preventDefault()
      void action?.()
    },
    onPointerCancel: () => { start.current = null; suppressUntil.current = Date.now() + 700 },
    onClick: (event) => {
      // Keyboard / assistive-tech activation has detail=0, and is never suppressed.
      if (event.detail > 0 && Date.now() < suppressUntil.current) return
      void action?.()
    },
  }
}
