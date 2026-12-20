import { describe, expect, test } from 'bun:test'
import { applyThemePaletteToDOM, personalTerminalTheme } from './personal-theme-palette'

/** 最小 <html> 替身：记录 class 与属性写入次数，验证幂等性。 */
function fakeRoot(initialClasses: string[] = [], initialAttributes: Record<string, string> = {}) {
  const classes = new Set(initialClasses)
  const attributes = new Map(Object.entries(initialAttributes))
  const writes = { class: 0, attribute: 0 }
  const root = {
    classList: {
      add: (name: string) => { writes.class++; classes.add(name) },
      remove: (name: string) => { writes.class++; classes.delete(name) },
      contains: (name: string) => classes.has(name),
      [Symbol.iterator]: () => classes[Symbol.iterator](),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { writes.attribute++; attributes.set(name, value) },
    removeAttribute: (name: string) => { writes.attribute++; attributes.delete(name) },
  }
  return { root: root as unknown as HTMLElement, classes, attributes, writes }
}

describe('applyThemePaletteToDOM', () => {
  test('默认配色不加任何类名或属性，且不触碰 DOM', () => {
    const { root, classes, attributes, writes } = fakeRoot(['dark'])
    applyThemePaletteToDOM('default', true, root)
    expect([...classes]).toEqual(['dark'])
    expect(attributes.size).toBe(0)
    expect(writes).toEqual({ class: 0, attribute: 0 })
  })

  test('未知 id 回退默认：移除残留的 palette 类与属性', () => {
    const { root, classes, attributes } = fakeRoot(['palette-removed-one', 'dark'], { 'data-theme-palette': 'removed-one', 'data-code-theme': 'github-dark' })
    applyThemePaletteToDOM('removed-one', true, root)
    expect([...classes]).toEqual(['dark'])
    expect(attributes.size).toBe(0)
  })

  test('NieR：添加 palette 类、属性与按明暗选择的代码主题；与 .dark 共存', () => {
    const { root, classes, attributes } = fakeRoot()
    applyThemePaletteToDOM('nier-automata', false, root)
    expect(classes.has('palette-nier-automata')).toBe(true)
    expect(attributes.get('data-theme-palette')).toBe('nier-automata')
    expect(attributes.get('data-code-theme')).toBe('github-light-high-contrast')
    applyThemePaletteToDOM('nier-automata', true, root)
    expect(attributes.get('data-code-theme')).toBe('github-dark')
    expect([...classes]).toEqual(['palette-nier-automata'])
  })

  test.each([
    ['nord', 'github-light-high-contrast', 'github-dark'],
    ['tokyo-night', 'github-light-high-contrast', 'github-dark'],
    ['swiss-ink', 'github-light-high-contrast', 'github-dark'],
  ])('%s：浅/深模式都应用 DOM 标记与代码主题', (id, lightTheme, darkTheme) => {
    const { root, classes, attributes } = fakeRoot()
    applyThemePaletteToDOM(id, false, root)
    expect(classes.has(`palette-${id}`)).toBe(true)
    expect(attributes.get('data-theme-palette')).toBe(id)
    expect(attributes.get('data-code-theme')).toBe(lightTheme)
    applyThemePaletteToDOM(id, true, root)
    expect(attributes.get('data-code-theme')).toBe(darkTheme)
  })

  test('幂等：重复应用同一状态不产生写入', () => {
    const { root, writes } = fakeRoot()
    applyThemePaletteToDOM('nier-automata', false, root)
    const before = { ...writes }
    applyThemePaletteToDOM('nier-automata', false, root)
    expect(writes).toEqual(before)
  })

  test('从 NieR 切回默认会清理类、属性与代码主题', () => {
    const { root, classes, attributes } = fakeRoot()
    applyThemePaletteToDOM('nier-automata', true, root)
    applyThemePaletteToDOM('default', true, root)
    expect([...classes]).toEqual([])
    expect(attributes.size).toBe(0)
  })
})

describe('personalTerminalTheme', () => {
  const base = { background: '#111113', foreground: '#e6e6e9', cursor: '#e6e6e9', selectionBackground: '#3f3f46' }

  test('默认配色返回原对象（引用相等），终端行为与改动前一致', () => {
    expect(personalTerminalTheme(base, 'default', true)).toBe(base)
    expect(personalTerminalTheme(base, 'default', false)).toBe(base)
    expect(personalTerminalTheme(base, 'unknown', false)).toBe(base)
  })

  test('NieR 浅色/深色使用各自的终端颜色，并保留基础主题里未覆盖的字段', () => {
    const light = personalTerminalTheme(base, 'nier-automata', false)
    const dark = personalTerminalTheme(base, 'nier-automata', true)
    expect(light.background).toBe('#ccc8b1')
    expect(light.foreground).toBe('#211f1b')
    expect(dark.background).toBe('#2b2923')
    expect(dark.foreground).toBe('#d1cdb7')
    expect(light.scrollbarSliderBackground).toMatch(/^#[0-9a-f]{6}$/)
    expect(light.black).toBeUndefined() // ANSI 16 色沿用 xterm 默认
    expect(personalTerminalTheme({ background: '#000000', foreground: '#ffffff' }, 'nier-automata', true).cursor).toBe('#d1cdb7')
  })
})
