/**
 * 个人版配色：聊天代码块的 Shiki 主题。
 *
 * 渲染层在非默认配色时把 `data-code-theme`（github-light-high-contrast / github-dark）写到 <html>，
 * 这里读取并订阅变化；默认配色没有该属性，返回 undefined，CodeBlock 保持原有默认主题。
 */
import * as React from 'react'

const ATTRIBUTE = 'data-code-theme'

export type PersonalCodeTheme = 'github-light-high-contrast' | 'github-dark'

function readSnapshot(): PersonalCodeTheme | undefined {
  if (typeof document === 'undefined') return undefined
  const value = document.documentElement.getAttribute(ATTRIBUTE)
  return value === 'github-light-high-contrast' || value === 'github-dark' ? value : undefined
}

function subscribe(onChange: () => void): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [ATTRIBUTE] })
  return () => observer.disconnect()
}

/** 当前配色要求的代码块 Shiki 主题；undefined 表示沿用默认。 */
export function usePersonalCodeTheme(): PersonalCodeTheme | undefined {
  return React.useSyncExternalStore(subscribe, readSnapshot, () => undefined)
}
