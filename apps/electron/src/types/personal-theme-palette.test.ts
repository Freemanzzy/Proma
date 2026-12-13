import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_THEME_PALETTE,
  findPersonalThemePalette,
  listPersonalThemePalettes,
  normalizeThemePalette,
  personalThemePaletteSetting,
} from './personal-theme-palette'
import { normalizeThemeSettings } from './settings'

describe('配色设置归一化', () => {
  test('已注册 id 原样保留', () => {
    expect(normalizeThemePalette('nier-automata')).toBe('nier-automata')
    expect(findPersonalThemePalette('nier-automata')?.name).toBe('NieR: Automata')
  })

  test('未知或非法值回退 default', () => {
    const values: unknown[] = [undefined, null, '', 'default', 'unknown-palette', 'NIER-AUTOMATA', ' nier-automata', '__proto__', 'constructor', 'toString', 12, {}, [], ['nier-automata']]
    for (const value of values) expect(normalizeThemePalette(value)).toBe(DEFAULT_THEME_PALETTE)
  })

  test('默认配色不落盘，非默认才写入 id', () => {
    expect(personalThemePaletteSetting(undefined)).toEqual({ themePalette: undefined })
    expect(personalThemePaletteSetting('default')).toEqual({ themePalette: undefined })
    expect(personalThemePaletteSetting('bogus')).toEqual({ themePalette: undefined })
    expect(personalThemePaletteSetting('nier-automata')).toEqual({ themePalette: 'nier-automata' })
    expect(JSON.stringify({ a: 1, ...personalThemePaletteSetting('bogus') })).toBe('{"a":1}')
  })

  test('注册表 id 都是安全 slug，且不含 default', () => {
    for (const palette of listPersonalThemePalettes()) {
      expect(palette.id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
      expect(palette.id).not.toBe(DEFAULT_THEME_PALETTE)
    }
  })

  test('与明暗模式正交：旧特殊风格迁移逻辑保持不变', () => {
    expect(normalizeThemeSettings('special', 'forest-light')).toEqual({ themeMode: 'system', themeStyle: 'default' })
    expect(normalizeThemeSettings('dark', 'default')).toEqual({ themeMode: 'dark', themeStyle: 'default' })
    expect(normalizeThemeSettings('light', 'default')).toEqual({ themeMode: 'light', themeStyle: 'default' })
  })
})
