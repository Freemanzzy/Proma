import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  CSS_VARIABLE_MAP,
  OPTIONAL_PALETTE_TOKENS,
  PaletteValidationError,
  REQUIRED_PALETTE_TOKENS,
  buildPaletteCss,
  buildPaletteMeta,
  buildVariableDeclarations,
  colorToHex,
  colorToHslaValue,
  colorToHslTriplet,
  contrastRatio,
  isValidPaletteId,
  listUnusedTokens,
  parseColor,
  validatePalette,
  validatePaletteSet,
} from './personal-palette-format'

const SOURCE_DIR = join(import.meta.dir, 'personal')
const GLOBALS_CSS = join(import.meta.dir, '../styles/globals.css')

function loadNier(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(SOURCE_DIR, 'nier-automata.json'), 'utf-8')) as Record<string, unknown>
}

function loadPaletteSource(id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(SOURCE_DIR, `${id}.json`), 'utf-8')) as Record<string, unknown>
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe('oklch → HSL 转换', () => {
  test.each([
    ['oklch(1 0 0)', '0 0% 100%'],
    ['oklch(0 0 0)', '0 0% 0%'],
    ['oklch(0.627955 0.257683 29.2339)', '0 100% 50%'], // #ff0000
    ['oklch(0.519752 0.176858 142.495)', '120 100% 25.1%'], // #008000
    ['oklch(0.452014 0.313214 264.052)', '240 100% 50%'], // #0000ff
    ['oklch(0.599871 0 0)', '0 0% 50.2%'], // #808080
    ['oklch(100% 0 0)', '0 0% 100%'],
  ])('%s → %s', (input, expected) => {
    expect(colorToHslTriplet(input)).toBe(expected)
  })

  test('NieR 主背景与 hex 对照', () => {
    expect(colorToHslTriplet('oklch(0.829796 0.031549 98.937)')).toBe('51.11 20.93% 74.71%')
    expect(colorToHex('oklch(0.829796 0.031549 98.937)')).toBe('#ccc8b1')
  })

  test('hex / rgb 输入与 oklch 等价', () => {
    expect(colorToHslTriplet('#ff0000')).toBe('0 100% 50%')
    expect(colorToHslTriplet('#f00')).toBe('0 100% 50%')
    expect(colorToHslTriplet('rgb(0, 128, 0)')).toBe('120 100% 25.1%')
    expect(colorToHslTriplet('rgb(0 128 0)')).toBe('120 100% 25.1%')
  })

  test('只在显式传入时输出 alpha', () => {
    expect(colorToHslTriplet('#ff0000', 0.35)).toBe('0 100% 50% / 0.35')
  })

  test('hex 往返：8 位 sRGB 在转换后保持不变', () => {
    for (const hex of ['#ccc8b1', '#2f2d26', '#211f1b', '#d1cdb7']) {
      const { h, s, l } = hslFromTriplet(colorToHslTriplet(hex))
      expect(hslToHex(h, s, l)).toBe(hex)
    }
  })

  test('WCAG 对比度：黑白为 21，同色为 1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrastRatio('#336699', '#336699')).toBeCloseTo(1, 5)
  })
})

function hslFromTriplet(triplet: string): { h: number; s: number; l: number } {
  const [h, s, l] = triplet.split(' ').map((part) => Number.parseFloat(part)) as [number, number, number]
  return { h, s, l }
}

function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100
  const lig = l / 100
  const k = (n: number): number => (n + h / 30) % 12
  const a = sat * Math.min(lig, 1 - lig)
  const f = (n: number): number => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return `#${[f(0), f(8), f(4)].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`
}

describe('颜色校验：拒绝非法值', () => {
  test.each([
    'red',
    'transparent',
    'var(--x)',
    'url(https://example.invalid/a.png)',
    'calc(1px + 2px)',
    'hsl(0 0% 0%)',
    'oklch(0.5 0.1 20) ; background: red',
    'oklch(0.5 0.1 20)}</style>',
    'oklch(1.5 0 0)',
    'oklch(0.5 0.9 20)',
    'oklch(-0.1 0 0)',
    'oklch(0.5 0.1)',
    'oklch(none 0 0)',
    '#12345',
    '#gggggg',
    'rgb(256, 0, 0)',
    'rgb(0, 0)',
    '',
    ' ',
    'javascript:alert(1)',
    `oklch(0.5 0.1 20 / ${'1'.repeat(100)})`,
  ])('拒绝 %p', (value) => {
    expect(() => parseColor(value)).toThrow()
  })

  test('拒绝非字符串', () => {
    for (const value of [null, undefined, 12, {}, []]) expect(() => parseColor(value)).toThrow()
  })

  test('接受合法写法（含百分比、deg、alpha）', () => {
    expect(() => parseColor('oklch(50% 0.1 120deg)')).not.toThrow()
    expect(() => parseColor('OKLCH(0.5 0.1 120)')).not.toThrow()
    expect(parseColor('oklch(0.5 0.1 120 / 50%)').alpha).toBe(0.5)
  })
})

describe('配色 JSON 校验', () => {
  test('NieR 通过校验，并区分浅色/深色变量集', () => {
    const palette = validatePalette(loadNier())
    expect(palette.id).toBe('nier-automata')
    expect(palette.appearance).toBe('light')
    expect(palette.light.canvas).not.toBe(palette.dark.canvas)
    for (const token of REQUIRED_PALETTE_TOKENS) {
      expect(palette.light[token]).toBeTruthy()
      expect(palette.dark[token]).toBeTruthy()
    }
  })

  test('新增 Nord、Tokyo Night、Swiss Ink 的注册信息与关键色相精确匹配', () => {
    const expected = [
      { id: 'nord', name: 'Nord', appearance: 'dark', lightCanvas: '#ECEFF4', darkCanvas: '#2E3440', lightAccent: '#4A6B96', darkAccent: '#88C0D0' },
      { id: 'tokyo-night', name: 'Tokyo Night', appearance: 'dark', lightCanvas: '#E6E7ED', darkCanvas: '#1A1B26', lightAccent: '#246ED4', darkAccent: '#7AA2F7' },
      { id: 'swiss-ink', name: 'Swiss Ink', appearance: 'light', lightCanvas: '#F7F7F5', darkCanvas: '#141413', lightAccent: '#C94412', darkAccent: '#F06436' },
    ] as const
    for (const item of expected) {
      const source = loadPaletteSource(item.id)
      const palette = validatePalette(source)
      expect(palette.id).toBe(item.id)
      expect(palette.name).toBe(item.name)
      expect(palette.appearance).toBe(item.appearance)
      expect(palette.light.canvas).toBe(item.lightCanvas)
      expect(palette.dark.canvas).toBe(item.darkCanvas)
      expect(palette.light.accent).toBe(item.lightAccent)
      expect(palette.dark.accent).toBe(item.darkAccent)
      for (const token of REQUIRED_PALETTE_TOKENS) {
        expect(palette.light[token]).toBeTruthy()
        expect(palette.dark[token]).toBeTruthy()
      }
    }
  })

  test('appearance=dark 时基础色为深色、variants.light 为浅色', () => {
    const source = loadNier() as { appearance: string; colors: unknown; variants: { dark: unknown } }
    const flipped = { ...source, appearance: 'dark', colors: source.variants.dark, variants: { light: source.colors } }
    const palette = validatePalette(flipped)
    expect(palette.dark.canvas).toBe((source.variants.dark as Record<string, string>).canvas as string)
  })

  const rejects: Array<[string, (json: Record<string, unknown>) => void, RegExp]> = [
    ['version 不是 1', (json) => { json.version = 2 }, /version/],
    ['缺少 version', (json) => { delete json.version }, /version/],
    ['id 含大写', (json) => { json.id = 'Nier' }, /id/],
    ['id 含下划线', (json) => { json.id = 'nier_automata' }, /id/],
    ['id 路径穿越', (json) => { json.id = '../x' }, /id/],
    ['id 含空格或注入', (json) => { json.id = 'a b{}' }, /id/],
    ['id 保留字 default', (json) => { json.id = 'default' }, /id/],
    ['id 过长', (json) => { json.id = `a${'b'.repeat(40)}` }, /id/],
    ['name 为空', (json) => { json.name = '  ' }, /name/],
    ['name 含控制字符', (json) => { json.name = 'a\nb' }, /name/],
    ['appearance 非法', (json) => { json.appearance = 'auto' }, /appearance/],
    ['未知顶层字段', (json) => { json.extra = 1 }, /未知顶层字段/],
    ['缺少 variants', (json) => { delete json.variants }, /variants/],
    ['variants 键与 appearance 冲突', (json) => { json.variants = { light: {} } }, /variants\.light 不允许/],
    ['colors 里含未知 token', (json) => { (json.colors as Record<string, string>).bogus = '#000000' }, /bogus/],
    ['colors 缺少必填 token', (json) => { delete (json.colors as Record<string, string>).canvas }, /colors\.canvas 缺失/],
    ['颜色不是合法字符串', (json) => { (json.colors as Record<string, string>).canvas = 'red' }, /colors\.canvas/],
    ['颜色含注入', (json) => { (json.colors as Record<string, string>).text = 'oklch(0.2 0 0); } body{display:none' }, /colors\.text/],
    ['颜色带透明度', (json) => { (json.colors as Record<string, string>).canvas = 'oklch(0.5 0.1 20 / 0.5)' }, /不透明/],
    ['深色变量集缺 token', (json) => { delete ((json.variants as { dark: Record<string, string> }).dark).sidebar }, /variants\.dark\.sidebar 缺失/],
  ]
  test.each(rejects)('拒绝：%s', (_label, mutate, pattern) => {
    const json = clone(loadNier())
    mutate(json)
    try {
      validatePalette(json)
      throw new Error('应当抛出 PaletteValidationError')
    } catch (error) {
      expect(error).toBeInstanceOf(PaletteValidationError)
      expect((error as PaletteValidationError).issues.join('\n')).toMatch(pattern)
    }
  })

  test('拒绝非对象根节点', () => {
    for (const value of [null, 1, 'x', [], undefined]) expect(() => validatePalette(value)).toThrow(PaletteValidationError)
  })

  test('可选 token 可以省略；未使用 token 被接受但不输出', () => {
    const json = clone(loadNier()) as { colors: Record<string, string>; variants: { dark: Record<string, string> } }
    for (const token of OPTIONAL_PALETTE_TOKENS) {
      delete json.colors[token]
      delete json.variants.dark[token]
    }
    expect(() => validatePalette(json)).not.toThrow()
  })

  test('配色集合：id 重复会被拒绝，结果按 id 排序', () => {
    const a = clone(loadNier())
    const b = { ...clone(loadNier()), id: 'aaa-test' }
    expect(() => validatePaletteSet([{ source: 'a.json', json: a }, { source: 'b.json', json: a }])).toThrow(/重复/)
    expect(validatePaletteSet([{ source: 'a.json', json: a }, { source: 'b.json', json: b }]).map((p) => p.id)).toEqual(['aaa-test', 'nier-automata'])
    expect(isValidPaletteId('aaa-test')).toBe(true)
  })
})

describe('映射完整性', () => {
  const nier = validatePalette(loadNier())

  test('映射表无重复变量，且每个 token 都存在于格式定义中', () => {
    const vars = CSS_VARIABLE_MAP.map((entry) => entry.cssVar)
    expect(new Set(vars).size).toBe(vars.length)
    const known = new Set<string>([...REQUIRED_PALETTE_TOKENS, ...OPTIONAL_PALETTE_TOKENS])
    for (const entry of CSS_VARIABLE_MAP) expect(known.has(entry.token)).toBe(true)
  })

  test('规格 §4 列出的目标变量全部被覆盖', () => {
    const vars = new Set(CSS_VARIABLE_MAP.map((entry) => entry.cssVar))
    for (const name of [
      '--background', '--foreground', '--muted', '--muted-foreground', '--border', '--input', '--ring',
      '--primary', '--primary-foreground', '--secondary', '--accent', '--destructive', '--card', '--popover', '--dialog',
      '--content-area', '--sidebar-surface', '--tabbar-surface', '--sidebar-control-surface', '--sidebar-control-surface-hover',
      '--input-surface', '--tab-surface', '--code-bg', '--dashed-border',
    ]) expect(vars.has(name)).toBe(true)
  })

  test('globals.css 的 :root / .dark 颜色变量全集都有映射（新增上游变量时此测试会提醒评估）', () => {
    const css = readFileSync(GLOBALS_CSS, 'utf-8')
    const declared = new Set<string>()
    for (const block of css.matchAll(/^\s*(?::root|\.dark)\s*\{([\s\S]*?)^\s*\}/gm)) {
      for (const match of (block[1] ?? '').matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)) declared.add(match[1] as string)
    }
    // 几何、阴影、字号与跟随 --primary 的变量不属于配色。
    const excluded = (name: string): boolean => /^--(radius|shadow-|md-preview-font-size|tab-indicator)/.test(name)
    const mapped = new Set(CSS_VARIABLE_MAP.map((entry) => entry.cssVar))
    const missing = [...declared].filter((name) => !excluded(name) && !mapped.has(name))
    expect(missing).toEqual([])
    expect(declared.size).toBeGreaterThan(30)
  })

  test('值契约：globals.css 里不是裸三元组的变量，映射必须输出完整颜色值（其余输出裸三元组，带 / 的必须有 alpha）', () => {
    const css = readFileSync(GLOBALS_CSS, 'utf-8')
    const values = new Map<string, string[]>()
    for (const block of css.matchAll(/^\s*(?::root|\.dark)\s*\{([\s\S]*?)^\s*\}/gm)) {
      for (const match of (block[1] ?? '').matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
        values.set(match[1] as string, [...(values.get(match[1] as string) ?? []), (match[2] as string).replace(/\/\*.*?\*\//g, '').trim()])
      }
    }
    const triplet = /^-?[\d.]+ [\d.]+% [\d.]+%( \/ [\d.]+)?$/
    const excluded = /^--(radius|shadow-|md-preview-font-size|tab-indicator)/
    const colorVars: string[] = []
    for (const entry of CSS_VARIABLE_MAP) {
      const declared = values.get(entry.cssVar)
      if (!declared) continue // 配色专用变量（--palette-*）不在 globals.css
      const kinds = new Set(declared.map((value) => (triplet.test(value) ? (value.includes('/') ? 'triplet-alpha' : 'triplet') : /^hsla?\(/.test(value) ? 'color' : `other:${value}`)))
      expect(kinds.size).toBe(1) // :root 与 .dark 的值形态一致
      const [kind] = [...kinds] as string[]
      if (kind === 'color') {
        colorVars.push(entry.cssVar)
        expect(entry.format).toBe('color')
      } else if (kind === 'triplet-alpha') {
        expect(entry.format ?? 'triplet').toBe('triplet')
        expect(entry.alpha).toBeDefined()
      } else {
        expect(kind).toBe('triplet')
        expect(entry.format ?? 'triplet').toBe('triplet')
        expect(entry.alpha).toBeUndefined()
      }
    }
    // 目前唯一的完整颜色值变量；上游以后新增此类变量时这里会失败，提醒补 format。
    expect(colorVars).toEqual(['--stop-hover-bg'])
    for (const [name, declared] of values) {
      if (excluded.test(name) || CSS_VARIABLE_MAP.some((entry) => entry.cssVar === name)) continue
      expect(declared.length).toBe(0) // 未映射变量已由「全集覆盖」测试拦截，这里只是兜底
    }
  })

  test('--stop-hover-bg 输出 hsla 完整颜色值，可直接用于 background-color', () => {
    const lines = buildVariableDeclarations(nier.light).filter(([name]) => name === '--stop-hover-bg')
    expect(lines).toEqual([['--stop-hover-bg', 'hsla(28, 31.91%, 72.35%, 1)']])
    const dark = buildVariableDeclarations(nier.dark).find(([name]) => name === '--stop-hover-bg')?.[1] as string
    expect(dark).toMatch(/^hsla\(\d+(\.\d+)?, \d+(\.\d+)?%, \d+(\.\d+)?%, 1\)$/)
    // 其他变量仍是裸三元组（hsl(var(--x)) 消费者不受影响）
    for (const [name, value] of buildVariableDeclarations(nier.light)) {
      if (name !== '--stop-hover-bg') expect(value.startsWith('hsla(')).toBe(false)
    }
  })

  test('colorToHslaValue：透明度参数与已知值', () => {
    expect(colorToHslaValue('#ff0000')).toBe('hsla(0, 100%, 50%, 1)')
    expect(colorToHslaValue('#ff0000', 0.12)).toBe('hsla(0, 100%, 50%, 0.12)')
  })

  test('每个目标变量在浅色与深色下都有合法值', () => {
    for (const colors of [nier.light, nier.dark]) {
      const declarations = buildVariableDeclarations(colors)
      expect(declarations.map(([name]) => name)).toEqual(CSS_VARIABLE_MAP.map((entry) => entry.cssVar))
      for (const [name, value] of declarations) {
        const isColor = CSS_VARIABLE_MAP.find((entry) => entry.cssVar === name)?.format === 'color'
        expect(value).toMatch(isColor
          ? /^hsla\(-?\d+(\.\d+)?, \d+(\.\d+)?%, \d+(\.\d+)?%, \d+(\.\d+)?\)$/
          : /^-?\d+(\.\d+)? \d+(\.\d+)?% \d+(\.\d+)?%( \/ \d+(\.\d+)?)?$/)
        expect(name.startsWith('--')).toBe(true)
      }
    }
  })

  test('生成的 CSS 含 html.palette-<id> 与 .dark 两套变量，且不含任意字符串', () => {
    const css = buildPaletteCss(nier)
    expect(css).toContain('html.palette-nier-automata {')
    expect(css).toContain('html.palette-nier-automata.dark {')
    for (const line of css.split('\n')) {
      expect(line).toMatch(/^(\/\*.*\*\/|html\.palette-[a-z0-9-]+(\.dark)? \{|\}|  --[a-z0-9-]+: ([-0-9. %/]+|hsla\(-?[0-9.]+, [0-9.]+%, [0-9.]+%, [0-9.]+\));)$/)
    }
  })

  test('未使用 token 即「可选 token」', () => {
    const unused = listUnusedTokens()
    expect(unused).toContain('sidebarRowActive')
    expect(unused).not.toContain('sidebarRowHover')
    expect(unused).toContain('error')
    expect(unused).not.toContain('errorForeground')
    expect(unused.every((token) => (OPTIONAL_PALETTE_TOKENS as readonly string[]).includes(token))).toBe(true)
  })

  test('元数据：浅色 NieR 用 github-light-high-contrast 代码主题，深色用 github-dark，终端颜色为 hex', () => {
    const meta = buildPaletteMeta(nier)
    expect(meta.light.codeTheme).toBe('github-light-high-contrast')
    expect(meta.dark.codeTheme).toBe('github-dark')
    expect(meta.light.terminal.background).toMatch(/^#[0-9a-f]{6}$/)
    expect(meta.dark.swatches).toHaveLength(4)
  })

  test('源目录里每个 JSON 都通过校验', () => {
    const files = readdirSync(SOURCE_DIR).filter((name) => name.endsWith('.json'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(() => validatePalette(JSON.parse(readFileSync(join(SOURCE_DIR, file), 'utf-8')))).not.toThrow()
    }
  })

  test('NieR 保留既有唯一裁剪项；新增三套配色零 sRGB 裁剪', () => {
    const clippedByPalette = new Map<string, string[]>()
    for (const file of readdirSync(SOURCE_DIR).filter((name) => name.endsWith('.json'))) {
      const palette = validatePalette(loadPaletteSource(file.replace(/\.json$/, '')))
      const clipped: string[] = []
      for (const mode of ['light', 'dark'] as const) {
        for (const [token, value] of Object.entries(palette[mode])) {
          if (parseColor(value).clipped) clipped.push(`${mode}.${token}`)
        }
      }
      clippedByPalette.set(palette.id, clipped)
    }
    expect(clippedByPalette.get('nier-automata')).toEqual(['light.searchMatchBackground'])
    expect(clippedByPalette.get('nord')).toEqual([])
    expect(clippedByPalette.get('tokyo-night')).toEqual([])
    expect(clippedByPalette.get('swiss-ink')).toEqual([])
  })
})
