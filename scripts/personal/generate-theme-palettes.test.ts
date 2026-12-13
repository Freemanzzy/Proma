import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GENERATED_CSS_PATH, GENERATED_REGISTRY_PATH, generateArtifacts } from './generate-theme-palettes'

describe('配色生成产物', () => {
  test('已提交的 CSS 与注册表与 renderer/themes/personal/*.json 一致（改了 JSON 请运行生成脚本）', () => {
    const { css, registry } = generateArtifacts()
    expect(readFileSync(GENERATED_CSS_PATH, 'utf-8')).toBe(css)
    expect(readFileSync(GENERATED_REGISTRY_PATH, 'utf-8')).toBe(registry)
  })
})
