#!/usr/bin/env bun
/**
 * 个人版配色对比度报告（WCAG 2.x）：bun scripts/personal/theme-palette-contrast.ts [palette-id]
 * 输出 Markdown 表格，正文类 <4.5、次要类 <3 标记为“不达标”，3–4.5 的次要类标记为“弱”。
 * 只读：不改配色，是否调整由人决定。说明见 docs/personal/theme-palettes.md。
 */
import {
  PaletteValidationError,
  contrastRatio,
  type PaletteColors,
  type PaletteDefinition,
  type PaletteToken,
  validatePaletteSet,
} from '../../apps/electron/src/renderer/themes/personal-palette-format'
import { loadPaletteSources } from './generate-theme-palettes'

type Kind = 'body' | 'secondary'
interface Pair { item: string; fg: PaletteToken; bg: PaletteToken; kind: Kind }

/** 实际界面里“文字 → 背景”的组合；括号内是承载它的 CSS 变量。 */
const PAIRS: readonly Pair[] = [
  { item: '正文 / 内容区（--foreground on --content-area）', fg: 'text', bg: 'canvas', kind: 'body' },
  { item: '正文 / 窗口背景（--foreground on --background）', fg: 'text', bg: 'chrome', kind: 'body' },
  { item: '正文 / 卡片（--card-foreground on --card）', fg: 'text', bg: 'surfaceRaised', kind: 'body' },
  { item: '正文 / 弹出层与弹窗（--popover-foreground on --popover/--dialog）', fg: 'text', bg: 'surfaceOverlay', kind: 'body' },
  { item: '正文 / 输入区（--foreground on --input-surface）', fg: 'text', bg: 'messageSurface', kind: 'body' },
  { item: '次要文字 / 内容区（--muted-foreground on --content-area）', fg: 'mutedForeground', bg: 'canvas', kind: 'secondary' },
  { item: '次要文字 / 卡片（--muted-foreground on --card）', fg: 'mutedForeground', bg: 'surfaceRaised', kind: 'secondary' },
  { item: '次要文字 / 弱背景（--muted-foreground on --muted）', fg: 'mutedForeground', bg: 'muted', kind: 'secondary' },
  { item: '次要文字 / 侧栏（--muted-foreground on --sidebar-surface）', fg: 'mutedForeground', bg: 'sidebar', kind: 'secondary' },
  { item: '次要文字 / 输入区（--muted-foreground on --input-surface）', fg: 'mutedForeground', bg: 'messageSurface', kind: 'secondary' },
  { item: '占位符 / 输入区（placeholder on --input-surface）', fg: 'placeholder', bg: 'messageSurface', kind: 'secondary' },
  { item: '占位符 / 内容区（placeholder on --content-area）', fg: 'placeholder', bg: 'canvas', kind: 'secondary' },
  { item: '侧栏文字（--sidebar-primary-foreground on --sidebar-surface）', fg: 'sidebarForeground', bg: 'sidebar', kind: 'body' },
  { item: '侧栏文字 / 悬停行（… on --sidebar-control-surface-hover）', fg: 'sidebarForeground', bg: 'sidebarRowHover', kind: 'body' },
  { item: '侧栏文字 / 控件（… on --sidebar-control-surface）', fg: 'sidebarForeground', bg: 'sidebarControlSurface', kind: 'body' },
  { item: '侧栏次要文字（sidebarMutedForeground on sidebar，token 未被应用使用）', fg: 'sidebarMutedForeground', bg: 'sidebar', kind: 'secondary' },
  { item: '主按钮文字（--primary-foreground on --primary）', fg: 'accentForeground', bg: 'accent', kind: 'body' },
  { item: '次按钮文字（--secondary-foreground on --secondary）', fg: 'secondaryForeground', bg: 'secondary', kind: 'body' },
  { item: '悬停/强调背景文字（--accent-foreground on --accent）', fg: 'accentSurfaceForeground', bg: 'accentSurface', kind: 'body' },
  { item: '危险按钮文字（--destructive-foreground on --destructive）', fg: 'accentForeground', bg: 'errorForeground', kind: 'body' },
  { item: '错误文字 / 内容区（--destructive 作文字色 on --content-area）', fg: 'errorForeground', bg: 'canvas', kind: 'body' },
  { item: '错误文字 / 卡片（--destructive on --card）', fg: 'errorForeground', bg: 'surfaceRaised', kind: 'body' },
  { item: '错误文字 / 侧栏（--destructive on --sidebar-surface）', fg: 'errorForeground', bg: 'sidebar', kind: 'body' },
  { item: '错误文字 / 错误底色（--destructive on --stop-hover-bg）', fg: 'errorForeground', bg: 'errorSurface', kind: 'body' },
  { item: '[对照] error token 作文字 / 内容区（未被应用使用）', fg: 'error', bg: 'canvas', kind: 'body' },
  { item: '[对照] 危险按钮文字用 error 作填充（未被应用使用）', fg: 'accentForeground', bg: 'error', kind: 'body' },
  { item: 'Tooltip 文字（--tooltip-foreground on --tooltip）', fg: 'messageActionForeground', bg: 'messageAction', kind: 'body' },
  { item: 'Tooltip 次要文字（--tooltip-muted on --tooltip）', fg: 'border', bg: 'messageAction', kind: 'secondary' },
  { item: '代码文字（codeForeground on codeBackground）', fg: 'codeForeground', bg: 'codeBackground', kind: 'body' },
  { item: '查找高亮（searchMatchForeground on searchMatchBackground）', fg: 'searchMatchForeground', bg: 'searchMatchBackground', kind: 'body' },
  { item: '当前查找高亮（…Active）', fg: 'searchMatchActiveForeground', bg: 'searchMatchActiveBackground', kind: 'body' },
  { item: '终端前景（terminalForeground on terminalBackground）', fg: 'terminalForeground', bg: 'terminalBackground', kind: 'body' },
  { item: '终端选区上的前景（terminalForeground on terminalSelection）', fg: 'terminalForeground', bg: 'terminalSelection', kind: 'body' },
]

/** xterm.js 默认 ANSI 16 色（Tango，当前终端沿用）。 */
const XTERM_ANSI: ReadonlyArray<[string, string]> = [
  ['black', '#2e3436'], ['red', '#cc0000'], ['green', '#4e9a06'], ['yellow', '#c4a000'], ['blue', '#3465a4'], ['magenta', '#75507b'], ['cyan', '#06989a'], ['white', '#d3d7cf'],
  ['brightBlack', '#555753'], ['brightRed', '#ef2929'], ['brightGreen', '#8ae234'], ['brightYellow', '#fce94f'], ['brightBlue', '#729fcf'], ['brightMagenta', '#ad7fa8'], ['brightCyan', '#34e2e2'], ['brightWhite', '#eeeeec'],
]

function verdict(ratio: number, kind: Kind): string {
  if (kind === 'body') return ratio >= 4.5 ? '' : '不达标 <4.5'
  if (ratio < 3) return '不达标 <3'
  return ratio < 4.5 ? '弱 3–4.5' : ''
}

function fmt(ratio: number): string {
  return ratio.toFixed(2)
}

const SAMPLE_TS = `// compute total
import { readFile } from 'node:fs/promises'
export async function total(items: Array<{ price: number }>, rate = 0.2): Promise<number> {
  const raw = items.reduce((sum, item) => sum + item.price, 0)
  if (raw > 100 && rate !== 0) { return Math.round(raw * (1 + rate)) }
  const text = await readFile('./data.json', 'utf8')
  return JSON.parse(text).length ?? 42
}
class Foo extends Bar { private x = true; static y: string = "s" }
`
const SAMPLE_PY = `# comment
def f(a: int, b="x") -> None:
    for i in range(10):
        print(f"{a}{i}", b)
`

type ShikiSample = Array<{ color: string; count: number }>

/** 用真实代码样例（TS + Python）tokenize，统计各前景色出现次数。 */
async function shikiSamples(): Promise<Record<'light' | 'dark', ShikiSample>> {
  const { createHighlighter } = await import('shiki')
  const highlighter = await createHighlighter({ themes: ['github-light-high-contrast', 'github-dark'], langs: ['typescript', 'python'] })
  const collect = (theme: 'github-light-high-contrast' | 'github-dark'): ShikiSample => {
    const counts = new Map<string, number>()
    for (const [code, lang] of [[SAMPLE_TS, 'typescript'], [SAMPLE_PY, 'python']] as const) {
      for (const line of highlighter.codeToTokens(code, { lang, theme }).tokens) {
        for (const token of line) {
          if (token.content.trim() && token.color && /^#[0-9a-f]{6}$/i.test(token.color)) {
            const key = token.color.toLowerCase()
            counts.set(key, (counts.get(key) ?? 0) + 1)
          }
        }
      }
    }
    return [...counts.entries()].map(([color, count]) => ({ color, count }))
  }
  return { light: collect('github-light-high-contrast'), dark: collect('github-dark') }
}

export function renderContrastReport(definition: PaletteDefinition, shiki: Record<'light' | 'dark', ShikiSample>): string {
  const lines: string[] = [`#### ${definition.name}（${definition.id}）`, '', '| 项目 | 浅色 | 深色 | 判定 |', '|---|---|---|---|']
  for (const pair of PAIRS) {
    const cells = (['light', 'dark'] as const).map((mode) => {
      const colors = definition[mode] as PaletteColors & Partial<Record<PaletteToken, string>>
      const fg = colors[pair.fg]
      const bg = colors[pair.bg]
      return fg && bg ? contrastRatio(fg, bg) : Number.NaN
    })
    const flags = (['light', 'dark'] as const).flatMap((mode, index) => {
      const ratio = cells[index] ?? Number.NaN
      const text = Number.isNaN(ratio) ? '' : verdict(ratio, pair.kind)
      return text ? [`${mode === 'light' ? '浅' : '深'}色${text}`] : []
    })
    lines.push(`| ${pair.item} | ${cells.map((v) => (Number.isNaN(v) ? '—' : fmt(v))).join(' | ')} | ${flags.join('；') || '达标'} |`)
  }
  lines.push('', '终端默认 ANSI 16 色（xterm 默认值）在终端背景上的对比度（<3 的色名）：', '')
  for (const mode of ['light', 'dark'] as const) {
    const background = definition[mode].terminalBackground
    const weak = XTERM_ANSI.filter(([, color]) => contrastRatio(color, background) < 3).map(([name, color]) => `${name} ${fmt(contrastRatio(color, background))}`)
    lines.push(`- ${mode === 'light' ? '浅色' : '深色'}：${weak.length ? weak.join('、') : '全部 ≥3'}`)
  }
  lines.push('', '代码块：真实代码样例（TS + Python）经 Shiki 着色后，各前景色在 codeBackground 上的对比度（按 token 出现次数统计）：', '')
  for (const mode of ['light', 'dark'] as const) {
    const code = definition[mode].codeBackground
    const theme = mode === 'light' ? 'github-light-high-contrast' : 'github-dark'
    const rows = shiki[mode]
    const total = rows.reduce((sum, row) => sum + row.count, 0)
    const under = (limit: number): number => rows.filter((row) => contrastRatio(row.color, code) < limit).reduce((sum, row) => sum + row.count, 0)
    const weak = rows.filter((row) => contrastRatio(row.color, code) < 4.5).sort((a, b) => contrastRatio(a.color, code) - contrastRatio(b.color, code)).map((row) => `${row.color} ${fmt(contrastRatio(row.color, code))}×${row.count}`)
    lines.push(`- ${mode === 'light' ? '浅色' : '深色'}（${theme}）：${total} 个 token，<4.5 有 ${under(4.5)} 个，<3 有 ${under(3)} 个；低于 4.5 的颜色：${weak.join('、') || '无'}`)
  }
  return lines.join('\n')
}

if (import.meta.main) {
  try {
    const only = process.argv[2]
    const definitions = validatePaletteSet(loadPaletteSources()).filter((definition) => !only || definition.id === only)
    const shiki = await shikiSamples()
    console.log(definitions.map((definition) => renderContrastReport(definition, shiki)).join('\n\n'))
  } catch (error) {
    if (error instanceof PaletteValidationError) {
      console.error(error.issues.join('\n'))
      process.exit(1)
    }
    throw error
  }
}
