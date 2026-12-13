#!/usr/bin/env bun
/**
 * 个人版配色生成器：读取 apps/electron/src/renderer/themes/personal/*.json，校验后生成
 *   - apps/electron/src/renderer/styles/personal-palettes.generated.css（html.palette-<id> / .dark 变量）
 *   - apps/electron/src/types/personal-theme-palettes.generated.ts（注册表：id、名称、色块、终端与代码主题）
 *
 * 用法：bun scripts/personal/generate-theme-palettes.ts [--check]
 *   --check 只比较，产物与源 JSON 不一致时以非零状态退出（单测同样覆盖这一点）。
 *
 * 说明见 docs/personal/theme-palettes.md。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  PaletteValidationError,
  parseColor,
  renderGeneratedCss,
  renderGeneratedRegistry,
  validatePaletteSet,
} from '../../apps/electron/src/renderer/themes/personal-palette-format'

const ROOT = resolve(import.meta.dir, '../..')
const SRC = join(ROOT, 'apps/electron/src')
export const PALETTE_SOURCE_DIR = join(SRC, 'renderer/themes/personal')
export const GENERATED_CSS_PATH = join(SRC, 'renderer/styles/personal-palettes.generated.css')
export const GENERATED_REGISTRY_PATH = join(SRC, 'types/personal-theme-palettes.generated.ts')

export function loadPaletteSources(dir = PALETTE_SOURCE_DIR): Array<{ source: string; json: unknown }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ source: name, json: JSON.parse(readFileSync(join(dir, name), 'utf-8')) as unknown }))
}

export function generateArtifacts(dir = PALETTE_SOURCE_DIR): { css: string; registry: string; clipped: string[] } {
  const definitions = validatePaletteSet(loadPaletteSources(dir))
  const clipped: string[] = []
  for (const definition of definitions) {
    for (const mode of ['light', 'dark'] as const) {
      for (const [token, value] of Object.entries(definition[mode])) {
        if (parseColor(value).clipped) clipped.push(`${definition.id}.${mode}.${token}`)
      }
    }
  }
  return { css: renderGeneratedCss(definitions), registry: renderGeneratedRegistry(definitions), clipped }
}

if (import.meta.main) {
  const check = process.argv.includes('--check')
  try {
    const { css, registry, clipped } = generateArtifacts()
    if (clipped.length > 0) console.warn(`提示：以下颜色超出 sRGB 色域，已按通道裁剪：${clipped.join(', ')}`)
    const targets: Array<[string, string]> = [[GENERATED_CSS_PATH, css], [GENERATED_REGISTRY_PATH, registry]]
    let stale = false
    for (const [path, content] of targets) {
      const current = existsSync(path) ? readFileSync(path, 'utf-8') : null
      if (current === content) continue
      if (check) {
        stale = true
        console.error(`产物已过期：${path.slice(ROOT.length + 1)}`)
      } else {
        writeFileSync(path, content)
        console.log(`已写入 ${path.slice(ROOT.length + 1)}`)
      }
    }
    if (stale) process.exit(1)
    if (check) console.log('配色产物与源 JSON 一致')
  } catch (error) {
    if (error instanceof PaletteValidationError) {
      console.error(error.issues.map((issue) => `  - ${issue}`).join('\n'))
      process.exit(1)
    }
    throw error
  }
}
