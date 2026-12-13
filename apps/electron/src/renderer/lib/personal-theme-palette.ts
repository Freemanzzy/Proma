/**
 * 个人版「配色」渲染层：状态原子、DOM 应用、终端主题与首帧缓存。
 *
 * 配色与明暗模式正交：`html.palette-<id>`（+ 既有 `.dark`）选择生成的变量集；
 * 默认配色不加任何类名/属性，界面保持改动前原样。
 * 说明见 docs/personal/theme-palettes.md。
 */
import * as React from 'react'
import { atom, useAtom, useAtomValue } from 'jotai'
import type { ITheme } from '@xterm/xterm'
import { resolvedThemeAtom } from '../atoms/theme'
import {
  DEFAULT_THEME_PALETTE,
  findPersonalThemePalette,
  normalizeThemePalette,
} from '../../types/personal-theme-palette'

/** localStorage 首帧缓存键（仅非默认配色才会写入）。 */
export const THEME_PALETTE_CACHE_KEY = 'proma-theme-palette'
/** 非默认配色时设置在 <html> 上的属性，供通用样式规则与终端/代码块使用。 */
export const THEME_PALETTE_ATTRIBUTE = 'data-theme-palette'
/** 聊天代码块应使用的 Shiki 主题（仅非默认配色时设置，packages/ui 的 CodeBlock 读取）。 */
export const CODE_THEME_ATTRIBUTE = 'data-code-theme'
const PALETTE_CLASS_PREFIX = 'palette-'

function readCachedThemePalette(): string {
  try {
    return normalizeThemePalette(localStorage.getItem(THEME_PALETTE_CACHE_KEY))
  } catch {
    return DEFAULT_THEME_PALETTE
  }
}

function cacheThemePalette(id: string): void {
  try {
    if (id === DEFAULT_THEME_PALETTE) localStorage.removeItem(THEME_PALETTE_CACHE_KEY)
    else localStorage.setItem(THEME_PALETTE_CACHE_KEY, id)
  } catch {
    // localStorage 不可用时忽略
  }
}

/**
 * 把配色应用到 <html>：幂等，目标状态与当前一致时不触碰 classList，
 * 避免与 vibrancy 合成层叠加造成闪烁（同 applyThemeToDOM）。
 */
export function applyThemePaletteToDOM(paletteId: string, isDark: boolean, root: HTMLElement = document.documentElement): void {
  const palette = findPersonalThemePalette(paletteId)
  const targetClass = palette ? `${PALETTE_CLASS_PREFIX}${palette.id}` : null
  const targetCodeTheme = palette ? palette[isDark ? 'dark' : 'light'].codeTheme : null

  const currentClasses = [...root.classList].filter((name) => name.startsWith(PALETTE_CLASS_PREFIX))
  const classesMatch = targetClass ? currentClasses.length === 1 && currentClasses[0] === targetClass : currentClasses.length === 0
  if (!classesMatch) {
    for (const name of currentClasses) if (name !== targetClass) root.classList.remove(name)
    if (targetClass) root.classList.add(targetClass)
  }
  const targetId = palette?.id ?? null
  if (root.getAttribute(THEME_PALETTE_ATTRIBUTE) !== targetId) {
    if (targetId) root.setAttribute(THEME_PALETTE_ATTRIBUTE, targetId)
    else root.removeAttribute(THEME_PALETTE_ATTRIBUTE)
  }
  if (root.getAttribute(CODE_THEME_ATTRIBUTE) !== targetCodeTheme) {
    if (targetCodeTheme) root.setAttribute(CODE_THEME_ATTRIBUTE, targetCodeTheme)
    else root.removeAttribute(CODE_THEME_ATTRIBUTE)
  }
}

/** 用户选择的配色 id（默认 `default`）。 */
export const themePaletteAtom = atom<string>(readCachedThemePalette())

// 模块加载即按缓存应用一次，让首批渲染的代码块等组件拿到正确的 data-code-theme。
if (typeof document !== 'undefined') {
  applyThemePaletteToDOM(readCachedThemePalette(), document.documentElement.classList.contains('dark'))
}

/** 更新配色并持久化；写入失败时回滚由调用方处理。 */
export async function updateThemePalette(id: string): Promise<void> {
  const normalized = normalizeThemePalette(id)
  cacheThemePalette(normalized)
  await window.electronAPI.updateSettings({ themePalette: normalized })
}

/**
 * 初始化并同步配色（挂在 ThemeInitializer 内）：从主进程设置加载、监听跨窗口变化、
 * 随配色/明暗变化应用到 DOM。手机端沿用现有设置读取通道（settings:get），变更需刷新页面。
 */
export function usePersonalThemePalette(): void {
  const [palette, setPalette] = useAtom(themePaletteAtom)
  const resolvedTheme = useAtomValue(resolvedThemeAtom)

  React.useEffect(() => {
    let active = true
    window.electronAPI.getSettings().then((settings) => {
      if (!active) return
      const id = normalizeThemePalette(settings.themePalette)
      cacheThemePalette(id)
      setPalette(id)
    }).catch(() => { /* 保留缓存值 */ })
    const dispose = window.electronAPI.onThemeSettingsChanged((payload) => {
      const id = normalizeThemePalette(payload.themePalette)
      cacheThemePalette(id)
      setPalette(id)
    })
    return () => {
      active = false
      dispose()
    }
  }, [setPalette])

  React.useEffect(() => {
    applyThemePaletteToDOM(palette, resolvedTheme === 'dark')
  }, [palette, resolvedTheme])
}

/**
 * 终端主题：默认配色返回原有常量；其他配色使用 JSON 的 terminal* 颜色（ANSI 16 色沿用 xterm 默认）。
 */
export function personalTerminalTheme(base: ITheme, paletteId: string, isDark: boolean): ITheme {
  const palette = findPersonalThemePalette(paletteId)
  if (!palette) return base
  const { terminal } = palette[isDark ? 'dark' : 'light']
  return {
    ...base,
    background: terminal.background,
    foreground: terminal.foreground,
    cursor: terminal.cursor,
    selectionBackground: terminal.selectionBackground,
    scrollbarSliderBackground: terminal.scrollbarSliderBackground,
    scrollbarSliderHoverBackground: terminal.scrollbarSliderHoverBackground,
    scrollbarSliderActiveBackground: terminal.scrollbarSliderHoverBackground,
  }
}

export interface PersonalTerminalAppearance {
  /** 传给 xterm 的主题。 */
  theme: ITheme
  /** 终端外层容器样式：默认配色为 undefined（沿用原有 Tailwind 类）。 */
  containerStyle: React.CSSProperties | undefined
}

/** 订阅配色与明暗，返回终端主题与容器样式；配色切换时 xterm 与容器同步更新。 */
export function usePersonalTerminalAppearance(base: ITheme): PersonalTerminalAppearance {
  const palette = useAtomValue(themePaletteAtom)
  const resolvedTheme = useAtomValue(resolvedThemeAtom)
  return React.useMemo(() => {
    const theme = personalTerminalTheme(base, palette, resolvedTheme === 'dark')
    return {
      theme,
      containerStyle: theme === base ? undefined : { backgroundColor: theme.background, color: theme.foreground },
    }
  }, [base, palette, resolvedTheme])
}
