/**
 * 个人版「配色」设置（与 themeMode 正交）。
 *
 * 配色 id 来自构建期生成的注册表（renderer/themes/personal/*.json →
 * types/personal-theme-palettes.generated.ts）；未知或非法值一律回退 `default`。
 * 说明见 docs/personal/theme-palettes.md。
 */
import { PERSONAL_THEME_PALETTES } from './personal-theme-palettes.generated'
import type { PersonalThemePaletteMeta } from './personal-theme-palettes.generated'

export type { PersonalThemePaletteMeta, PersonalThemePaletteVariantMeta } from './personal-theme-palettes.generated'

/** 默认配色：不加任何 palette 类名，界面与加入配色功能前完全一致。 */
export const DEFAULT_THEME_PALETTE = 'default'

/** 已注册的配色（不含 default）。 */
export function listPersonalThemePalettes(): readonly PersonalThemePaletteMeta[] {
  return PERSONAL_THEME_PALETTES
}

export function findPersonalThemePalette(id: unknown): PersonalThemePaletteMeta | undefined {
  return typeof id === 'string' ? PERSONAL_THEME_PALETTES.find((palette) => palette.id === id) : undefined
}

/** 未知 / 非字符串 / 非法值 → default。 */
export function normalizeThemePalette(value: unknown): string {
  return findPersonalThemePalette(value)?.id ?? DEFAULT_THEME_PALETTE
}

/**
 * 写入设置文件用：默认配色不落盘（保持 settings.json 与改动前一致），非默认才写入 id。
 * 返回 undefined 时 JSON.stringify 会省略该键。
 */
export function personalThemePaletteSetting(value: unknown): { themePalette: string | undefined } {
  const id = normalizeThemePalette(value)
  return { themePalette: id === DEFAULT_THEME_PALETTE ? undefined : id }
}
