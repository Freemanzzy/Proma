/**
 * 个人版「配色」通用格式：校验、颜色转换、CSS 变量映射与产物生成。
 *
 * 纯函数、无 DOM / Node 依赖：既供 scripts/personal/generate-theme-palettes.ts 在构建前生成
 * CSS 与注册表，也供单测与（将来）运行时导入复用。格式与映射表说明见 docs/personal/theme-palettes.md。
 *
 * 安全约束：颜色只接受 oklch()/hex/rgb() 的严格语法，并先转成数值再输出；
 * 任何用户字符串都不会原样进入生成的 CSS（id 仅允许安全 slug）。
 */

export const PALETTE_FORMAT_VERSION = 1
export const DEFAULT_PALETTE_ID = 'default'

// ===== Token 表 =====

/** 映射表与调色板专用变量实际消费的 token（必填）。 */
export const REQUIRED_PALETTE_TOKENS = [
  'canvas', 'chrome', 'text', 'border', 'input', 'focus',
  'accent', 'accentForeground', 'secondary', 'secondaryForeground', 'muted', 'mutedForeground',
  'placeholder', 'errorForeground', 'errorSurface', 'accentSurface', 'accentSurfaceForeground',
  'surfaceRaised', 'surfaceOverlay', 'messageSurface', 'messageAction', 'messageActionForeground',
  'codeBackground', 'codeForeground',
  'searchMatchBackground', 'searchMatchForeground', 'searchMatchActiveBackground', 'searchMatchActiveForeground',
  'sidebar', 'sidebarForeground', 'sidebarControlSurface', 'sidebarRowHover', 'sidebarBorder', 'toolbar',
  'terminalBackground', 'terminalForeground', 'terminalCursor', 'terminalSelection', 'terminalScrollbar', 'terminalScrollbarHover',
] as const

/** 格式 v1 已定义、但当前应用没有对应 CSS 变量的 token（可选；接受并校验，不输出）。 */
export const OPTIONAL_PALETTE_TOKENS = [
  'toolbarForeground', 'toolbarBorder', 'toolbarControl', 'toolbarControlForeground', 'toolbarControlHover',
  'surface', 'textMuted', 'secondaryLabel', 'iconMuted', 'error',
  'warning', 'warningForeground', 'warningSurface', 'update', 'updateForeground', 'updateSurface',
  'messageForeground', 'messageActionHover',
  'sidebarMutedForeground', 'sidebarRowActive', 'sidebarRowSelected',
] as const

export type RequiredPaletteToken = (typeof REQUIRED_PALETTE_TOKENS)[number]
export type OptionalPaletteToken = (typeof OPTIONAL_PALETTE_TOKENS)[number]
export type PaletteToken = RequiredPaletteToken | OptionalPaletteToken
export type PaletteColors = Record<RequiredPaletteToken, string> & Partial<Record<OptionalPaletteToken, string>>

const ALL_TOKENS: ReadonlySet<string> = new Set<string>([...REQUIRED_PALETTE_TOKENS, ...OPTIONAL_PALETTE_TOKENS])

// ===== CSS 变量映射表 =====

/** 一条映射：JSON token → 现有 CSS 变量（HSL 三元组，可带固定 alpha）。 */
export interface PaletteVariableMapping {
  cssVar: string
  token: PaletteToken
  /**
   * 现有变量的值契约：`triplet`（默认）= 裸 HSL 三元组，由 `hsl(var(--x))` 消费；
   * `color` = 完整颜色值 `hsla(h, s%, l%, a)`，由 `background-color: var(--x)` 直接消费
   * （globals.css 里值不是裸三元组的变量，目前只有 --stop-hover-bg）。
   */
  format?: 'triplet' | 'color'
  /** triplet：输出 ` / a` 后缀（如 --dashed-border）；color：hsla 的透明度（默认 1）。 */
  alpha?: number
}

/** 映射到 globals.css 既有变量；覆盖 :root / .dark 中除阴影与几何以外的全部颜色变量。 */
export const CSS_VARIABLE_MAP: readonly PaletteVariableMapping[] = [
  { cssVar: '--background', token: 'chrome' },
  { cssVar: '--foreground', token: 'text' },
  { cssVar: '--sidebar-primary-foreground', token: 'sidebarForeground' },
  { cssVar: '--muted', token: 'muted' },
  { cssVar: '--muted-foreground', token: 'mutedForeground' },
  { cssVar: '--border', token: 'border' },
  { cssVar: '--input', token: 'input' },
  { cssVar: '--ring', token: 'focus' },
  { cssVar: '--primary', token: 'accent' },
  { cssVar: '--primary-foreground', token: 'accentForeground' },
  { cssVar: '--secondary', token: 'secondary' },
  { cssVar: '--secondary-foreground', token: 'secondaryForeground' },
  { cssVar: '--accent', token: 'accentSurface' },
  { cssVar: '--accent-foreground', token: 'accentSurfaceForeground' },
  // 一个 --destructive 同时用作文字色与按钮填充：取文字安全的 errorForeground（error 作文字仅 3.2–3.8:1）。
  { cssVar: '--destructive', token: 'errorForeground' },
  { cssVar: '--destructive-foreground', token: 'accentForeground' },
  // 完整颜色值契约（消费者 input-toolbar-styles.ts 直接 background-color: var(--stop-hover-bg)）。
  // 默认配色是半透明红（浅色 hsla(0,80%,60%,0.12)）/ 不透明暗红（深色）；errorSurface 本身已是浅色实心底色，
  // 再乘 0.12 在米色上几乎看不见，所以保持不透明（alpha 1），与默认深色的不透明做法一致。
  { cssVar: '--stop-hover-bg', token: 'errorSurface', format: 'color', alpha: 1 },
  { cssVar: '--card', token: 'surfaceRaised' },
  { cssVar: '--card-foreground', token: 'text' },
  { cssVar: '--popover', token: 'surfaceOverlay' },
  { cssVar: '--popover-foreground', token: 'text' },
  { cssVar: '--dialog', token: 'surfaceOverlay' },
  { cssVar: '--dialog-foreground', token: 'text' },
  { cssVar: '--content-area', token: 'canvas' },
  { cssVar: '--sidebar-surface', token: 'sidebar' },
  { cssVar: '--tabbar-surface', token: 'toolbar' },
  { cssVar: '--tab-surface', token: 'canvas' },
  { cssVar: '--sidebar-control-surface', token: 'sidebarControlSurface' },
  { cssVar: '--sidebar-control-surface-hover', token: 'sidebarRowHover' },
  { cssVar: '--sidebar-control-stroke', token: 'sidebarBorder', alpha: 0.6 },
  { cssVar: '--input-surface', token: 'messageSurface' },
  { cssVar: '--tooltip', token: 'messageAction' },
  { cssVar: '--tooltip-foreground', token: 'messageActionForeground' },
  { cssVar: '--tooltip-muted', token: 'border' },
  { cssVar: '--code-bg', token: 'codeBackground' },
  { cssVar: '--dashed-border', token: 'text', alpha: 0.35 },
  { cssVar: '--dashed-border-hover', token: 'text', alpha: 0.5 },
  // 调色板专用变量：仅由 styles/personal-palettes.css 中的 [data-theme-palette] 规则消费。
  { cssVar: '--palette-code-foreground', token: 'codeForeground' },
  { cssVar: '--palette-placeholder', token: 'placeholder' },
  { cssVar: '--palette-search-match-bg', token: 'searchMatchBackground' },
  { cssVar: '--palette-search-match-fg', token: 'searchMatchForeground' },
  { cssVar: '--palette-search-match-active-bg', token: 'searchMatchActiveBackground' },
  { cssVar: '--palette-search-match-active-fg', token: 'searchMatchActiveForeground' },
]

/** 映射表之外被消费的 token（终端主题）。 */
const TERMINAL_TOKENS: readonly RequiredPaletteToken[] = [
  'terminalBackground', 'terminalForeground', 'terminalCursor', 'terminalSelection', 'terminalScrollbar', 'terminalScrollbarHover',
]

/** 没有被任何输出消费的 token（均为可选 token；格式已接受并校验，但应用暂无对应变量）。 */
export function listUnusedTokens(): PaletteToken[] {
  const used = new Set<string>([...CSS_VARIABLE_MAP.map((entry) => entry.token), ...TERMINAL_TOKENS])
  return [...REQUIRED_PALETTE_TOKENS, ...OPTIONAL_PALETTE_TOKENS].filter((token) => !used.has(token))
}

// ===== 颜色解析与转换 =====

export class PaletteValidationError extends Error {
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`配色校验失败：${issues.join('；')}`)
    this.name = 'PaletteValidationError'
    this.issues = issues
  }
}

export interface Rgb { r: number; g: number; b: number }

const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?'
const OKLCH_RE = new RegExp(`^oklch\\(\\s*(${NUM})(%?)\\s+(${NUM})(%?)\\s+(${NUM})(?:deg)?\\s*(?:/\\s*(${NUM})(%?)\\s*)?\\)$`, 'i')
const RGB_RE = new RegExp(`^rgba?\\(\\s*(\\d{1,3})\\s*[,\\s]\\s*(\\d{1,3})\\s*[,\\s]\\s*(\\d{1,3})\\s*(?:[,/]\\s*(${NUM})(%?)\\s*)?\\)$`, 'i')
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const MAX_COLOR_LENGTH = 80

function srgbEncode(linear: number): number {
  const v = Math.min(1, Math.max(0, linear))
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055
}

function srgbDecode(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
}

/** OKLCH → 线性 sRGB（未裁剪），用于判断是否在 sRGB 色域内。 */
export function oklchToLinearSrgb(lightness: number, chroma: number, hueDegrees: number): [number, number, number] {
  const hue = (hueDegrees * Math.PI) / 180
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)
  const l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3)
  const m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3)
  const s = Math.pow(lightness - 0.0894841775 * a - 1.2914855480 * b, 3)
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
}

/** OKLCH → sRGB（0–1，超出色域时按通道裁剪）。 */
export function oklchToSrgb(lightness: number, chroma: number, hueDegrees: number): Rgb {
  const [r, g, b] = oklchToLinearSrgb(lightness, chroma, hueDegrees)
  return { r: srgbEncode(r), g: srgbEncode(g), b: srgbEncode(b) }
}

/** sRGB（0–1）→ HSL；返回 h∈[0,360)、s/l∈[0,100]。 */
export function srgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d < 1e-9) return { h: 0, s: 0, l: l * 100 }
  const s = d / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  h *= 60
  if (h < 0) h += 360
  return { h, s: s * 100, l: l * 100 }
}

export interface ParsedColor {
  rgb: Rgb
  alpha: number
  /** 仅 oklch 输入：转换前是否落在 sRGB 色域之外（已按通道裁剪）。 */
  clipped: boolean
}

/** 严格解析 oklch()/#hex/rgb()；其他任何字符串抛出 Error。 */
export function parseColor(input: unknown): ParsedColor {
  if (typeof input !== 'string') throw new Error('颜色必须是字符串')
  const text = input.trim()
  if (text.length === 0 || text.length > MAX_COLOR_LENGTH) throw new Error('颜色长度不合法')

  const oklch = OKLCH_RE.exec(text)
  if (oklch) {
    const lightnessRaw = Number(oklch[1])
    const chromaRaw = Number(oklch[3])
    const hue = Number(oklch[5])
    const lightness = oklch[2] ? lightnessRaw / 100 : lightnessRaw
    const chroma = oklch[4] ? (chromaRaw / 100) * 0.4 : chromaRaw
    if (![lightness, chroma, hue].every(Number.isFinite)) throw new Error('oklch 数值不合法')
    if (lightness < 0 || lightness > 1) throw new Error('oklch 亮度必须在 0–1（或 0%–100%）')
    if (chroma < 0 || chroma > 0.5) throw new Error('oklch 色度必须在 0–0.5')
    const alpha = parseAlpha(oklch[6], oklch[7])
    const linear = oklchToLinearSrgb(lightness, chroma, hue)
    const clipped = linear.some((value) => value < -0.0005 || value > 1.0005)
    return { rgb: oklchToSrgb(lightness, chroma, hue), alpha, clipped }
  }

  const hex = HEX_RE.exec(text)
  if (hex) {
    const short = hex[1] ?? ''
    const digits = short.length === 3 ? [...short].map((c) => c + c).join('') : short
    const value = Number.parseInt(digits, 16)
    return { rgb: { r: ((value >> 16) & 255) / 255, g: ((value >> 8) & 255) / 255, b: (value & 255) / 255 }, alpha: 1, clipped: false }
  }

  const rgb = RGB_RE.exec(text)
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] as [number, number, number]
    if (r > 255 || g > 255 || b > 255) throw new Error('rgb 通道必须在 0–255')
    return { rgb: { r: r / 255, g: g / 255, b: b / 255 }, alpha: parseAlpha(rgb[4], rgb[5]), clipped: false }
  }

  throw new Error('只接受 oklch()、#rgb/#rrggbb 与 rgb() 颜色')
}

function parseAlpha(value: string | undefined, percent: string | undefined): number {
  if (value === undefined) return 1
  const alpha = percent ? Number(value) / 100 : Number(value)
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) throw new Error('透明度必须在 0–1')
  return alpha
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function formatNumber(value: number): string {
  // 去掉多余的 0；-0 归一为 0。
  const rounded = roundTo(value, 2)
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

/** 颜色 → 项目 CSS 变量使用的 HSL 三元组，如 `98.94 12.5% 76.2%`；alpha 仅在显式传入时输出。 */
export function colorToHslTriplet(input: string, alpha?: number): string {
  const parsed = parseColor(input)
  const { h, s, l } = srgbToHsl(parsed.rgb)
  const base = `${formatNumber(h)} ${formatNumber(s)}% ${formatNumber(l)}%`
  return alpha === undefined ? base : `${base} / ${formatNumber(alpha)}`
}

/** 颜色 → 完整 CSS 颜色值 `hsla(h, s%, l%, a)`（供按完整颜色消费的变量使用）。 */
export function colorToHslaValue(input: string, alpha = 1): string {
  const { h, s, l } = srgbToHsl(parseColor(input).rgb)
  return `hsla(${formatNumber(h)}, ${formatNumber(s)}%, ${formatNumber(l)}%, ${formatNumber(alpha)})`
}

/** 颜色 → #rrggbb（供 xterm 主题与色块预览使用）。 */
export function colorToHex(input: string): string {
  const { rgb } = parseColor(input)
  const channel = (value: number): string => Math.round(Math.min(1, Math.max(0, value)) * 255).toString(16).padStart(2, '0')
  return `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`
}

/** WCAG 2.x 相对亮度。 */
export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbDecode(rgb.r) + 0.7152 * srgbDecode(rgb.g) + 0.0722 * srgbDecode(rgb.b)
}

/** WCAG 对比度（1–21）。 */
export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(parseColor(foreground).rgb)
  const b = relativeLuminance(parseColor(background).rgb)
  const [hi, lo] = a >= b ? [a, b] : [b, a]
  return (hi + 0.05) / (lo + 0.05)
}

// ===== 校验 =====

export type PaletteAppearance = 'light' | 'dark'

export interface PaletteDefinition {
  version: 1
  id: string
  name: string
  appearance: PaletteAppearance
  /** 浅色变量集。 */
  light: PaletteColors
  /** 深色变量集。 */
  dark: PaletteColors
}

const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const MAX_ID_LENGTH = 32
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['version', 'id', 'name', 'appearance', 'colors', 'variants'])

/** 是否为合法的配色 id（安全 slug，且不是保留字 default）。 */
export function isValidPaletteId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && ID_RE.test(value) && value !== DEFAULT_PALETTE_ID
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateColorSet(label: string, value: unknown, issues: string[]): PaletteColors | undefined {
  if (!isPlainObject(value)) {
    issues.push(`${label} 必须是对象`)
    return undefined
  }
  const before = issues.length
  const output: Record<string, string> = {}
  for (const key of Object.keys(value)) {
    if (!ALL_TOKENS.has(key)) {
      issues.push(`${label}.${key} 不是已知 token`)
      continue
    }
    const raw = value[key]
    try {
      const parsed = parseColor(raw)
      if (parsed.alpha !== 1) throw new Error('格式 v1 的颜色必须不透明')
      output[key] = (raw as string).trim()
    } catch (error) {
      issues.push(`${label}.${key}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const token of REQUIRED_PALETTE_TOKENS) {
    if (!(token in value)) issues.push(`${label}.${token} 缺失`)
  }
  return issues.length === before ? (output as PaletteColors) : undefined
}

/** 校验并规范化一份配色 JSON；任何问题一次性收集后抛出 PaletteValidationError。 */
export function validatePalette(input: unknown): PaletteDefinition {
  const issues: string[] = []
  if (!isPlainObject(input)) throw new PaletteValidationError(['根节点必须是对象'])
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) issues.push(`未知顶层字段 ${key}`)
  }
  if (input.version !== PALETTE_FORMAT_VERSION) issues.push(`只支持 version ${PALETTE_FORMAT_VERSION}`)
  if (!isValidPaletteId(input.id)) issues.push('id 必须是小写字母/数字/连字符组成的安全 slug（≤32 字符，且不能是 default）')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) issues.push('name 必须是 1–40 个字符的可见文本')
  const appearance = input.appearance
  if (appearance !== 'light' && appearance !== 'dark') issues.push('appearance 必须是 light 或 dark')

  const base = validateColorSet('colors', input.colors, issues)
  let variant: PaletteColors | undefined
  if (!isPlainObject(input.variants)) {
    issues.push('variants 必须是对象，并包含与 appearance 相反的另一套颜色')
  } else {
    const other = appearance === 'dark' ? 'light' : 'dark'
    for (const key of Object.keys(input.variants)) {
      if (key !== other) issues.push(`variants.${key} 不允许（appearance=${String(appearance)} 时只能提供 ${other}）`)
    }
    variant = validateColorSet(`variants.${other}`, input.variants[other], issues)
  }

  if (issues.length > 0 || !base || !variant || (appearance !== 'light' && appearance !== 'dark')) {
    throw new PaletteValidationError(issues.length > 0 ? issues : ['未知错误'])
  }
  return {
    version: 1,
    id: input.id as string,
    name,
    appearance,
    light: appearance === 'light' ? base : variant,
    dark: appearance === 'dark' ? base : variant,
  }
}

// ===== 产物生成 =====

export type PersonalCodeShikiTheme = 'github-light-high-contrast' | 'github-dark'

export interface PaletteVariantMeta {
  /** 色块预览：背景、侧栏、正文、强调。 */
  swatches: readonly [string, string, string, string]
  terminal: {
    background: string
    foreground: string
    cursor: string
    selectionBackground: string
    scrollbarSliderBackground: string
    scrollbarSliderHoverBackground: string
  }
  /**
   * 聊天代码块应使用的 Shiki 主题：代码背景较亮用 github-light-high-contrast，否则 github-dark。
   * 选高对比版是因为 github-light 为纯白底设计，在米色等带色底上约 1/3 的 token 低于 3:1
   * （NieR 实测：github-light 46/126 个 token <3:1，high-contrast 仅 2/126）。
   */
  codeTheme: PersonalCodeShikiTheme
}

export interface PersonalThemePaletteMeta {
  id: string
  name: string
  appearance: PaletteAppearance
  light: PaletteVariantMeta
  dark: PaletteVariantMeta
}

function variantMeta(colors: PaletteColors): PaletteVariantMeta {
  const code = parseColor(colors.codeBackground)
  return {
    swatches: [colorToHex(colors.canvas), colorToHex(colors.sidebar), colorToHex(colors.text), colorToHex(colors.accent)],
    terminal: {
      background: colorToHex(colors.terminalBackground),
      foreground: colorToHex(colors.terminalForeground),
      cursor: colorToHex(colors.terminalCursor),
      selectionBackground: colorToHex(colors.terminalSelection),
      scrollbarSliderBackground: colorToHex(colors.terminalScrollbar),
      scrollbarSliderHoverBackground: colorToHex(colors.terminalScrollbarHover),
    },
    codeTheme: relativeLuminance(code.rgb) > 0.4 ? 'github-light-high-contrast' : 'github-dark',
  }
}

export function buildPaletteMeta(definition: PaletteDefinition): PersonalThemePaletteMeta {
  return {
    id: definition.id,
    name: definition.name,
    appearance: definition.appearance,
    light: variantMeta(definition.light),
    dark: variantMeta(definition.dark),
  }
}

/** 某个变量集在映射表下的 CSS 声明（顺序与映射表一致）。 */
export function buildVariableDeclarations(colors: PaletteColors): Array<[string, string]> {
  return CSS_VARIABLE_MAP.map(({ cssVar, token, alpha, format }) => {
    const value = colors[token]
    if (value === undefined) throw new Error(`缺少 token ${token}（${cssVar}）`)
    return [cssVar, format === 'color' ? colorToHslaValue(value, alpha) : colorToHslTriplet(value, alpha)]
  })
}

function cssBlock(selector: string, declarations: Array<[string, string]>): string {
  return `${selector} {\n${declarations.map(([name, value]) => `  ${name}: ${value};`).join('\n')}\n}`
}

/** 某个配色的 CSS：`html.palette-<id>`（浅色）与 `html.palette-<id>.dark`（深色）。 */
export function buildPaletteCss(definition: PaletteDefinition): string {
  const className = `html.palette-${definition.id}`
  return [
    `/* ${definition.id}（由 scripts/personal/generate-theme-palettes.ts 生成，勿手改） */`,
    cssBlock(className, buildVariableDeclarations(definition.light)),
    cssBlock(`${className}.dark`, buildVariableDeclarations(definition.dark)),
  ].join('\n')
}

export const GENERATED_CSS_HEADER = '/* 个人版配色变量：由 scripts/personal/generate-theme-palettes.ts 从 renderer/themes/personal/*.json 生成，勿手改。 */\n'

export function renderGeneratedCss(definitions: readonly PaletteDefinition[]): string {
  return `${GENERATED_CSS_HEADER}\n${definitions.map(buildPaletteCss).join('\n\n')}\n`
}

export function renderGeneratedRegistry(definitions: readonly PaletteDefinition[]): string {
  const metas = definitions.map(buildPaletteMeta)
  return `// 由 scripts/personal/generate-theme-palettes.ts 从 renderer/themes/personal/*.json 生成，勿手改。
export interface PersonalThemePaletteVariantMeta {
  swatches: readonly [string, string, string, string]
  terminal: {
    background: string
    foreground: string
    cursor: string
    selectionBackground: string
    scrollbarSliderBackground: string
    scrollbarSliderHoverBackground: string
  }
  codeTheme: 'github-light-high-contrast' | 'github-dark'
}

export interface PersonalThemePaletteMeta {
  id: string
  name: string
  appearance: 'light' | 'dark'
  light: PersonalThemePaletteVariantMeta
  dark: PersonalThemePaletteVariantMeta
}

export const PERSONAL_THEME_PALETTES: readonly PersonalThemePaletteMeta[] = ${JSON.stringify(metas, null, 2)}
`
}

/** 校验多份配色并保证 id 唯一；按 id 排序，保证产物稳定。 */
export function validatePaletteSet(entries: ReadonlyArray<{ source: string; json: unknown }>): PaletteDefinition[] {
  const definitions: PaletteDefinition[] = []
  const seen = new Map<string, string>()
  const issues: string[] = []
  for (const { source, json } of entries) {
    try {
      const definition = validatePalette(json)
      const previous = seen.get(definition.id)
      if (previous) {
        issues.push(`${source}：id ${definition.id} 与 ${previous} 重复`)
        continue
      }
      seen.set(definition.id, source)
      definitions.push(definition)
    } catch (error) {
      if (error instanceof PaletteValidationError) issues.push(...error.issues.map((issue) => `${source}：${issue}`))
      else throw error
    }
  }
  if (issues.length > 0) throw new PaletteValidationError(issues)
  return definitions.sort((a, b) => a.id.localeCompare(b.id))
}
