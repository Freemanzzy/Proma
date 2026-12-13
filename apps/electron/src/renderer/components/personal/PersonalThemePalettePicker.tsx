/**
 * 个人版外观设置：配色选择（与明暗模式独立）。
 *
 * 选项 = 默认 + 构建期注册的配色；色块按当前明暗预览。手机端沿用外观设置的通道策略
 * （settings:update 不对手机开放），这里只显示当前配色并禁用切换。
 */
import * as React from 'react'
import { useAtom, useAtomValue } from 'jotai'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import { resolvedThemeAtom } from '@/atoms/theme'
import { themePaletteAtom, updateThemePalette } from '@/lib/personal-theme-palette'
import { cn } from '@/lib/utils'
import { DEFAULT_THEME_PALETTE, listPersonalThemePalettes, normalizeThemePalette } from '../../../types/personal-theme-palette'
import { DESCRIPTION_CLASS, LABEL_CLASS } from '../settings/primitives'

/** 默认配色的预览色块：背景、侧栏、正文、强调（取自 globals.css 的 :root / .dark）。 */
const DEFAULT_SWATCHES = {
  light: ['#ffffff', '#fcfcfb', '#0a0a0a', '#171717'],
  dark: ['#121212', '#1a1a1a', '#fafafa', '#fafafa'],
} as const

interface PaletteOption {
  id: string
  name: string
  swatches: readonly string[]
}

export function PersonalThemePalettePicker(): React.ReactElement {
  const [palette, setPalette] = useAtom(themePaletteAtom)
  const resolvedTheme = useAtomValue(resolvedThemeAtom)
  const isRemote = Boolean((window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__)
  const mode = resolvedTheme === 'dark' ? 'dark' : 'light'

  const options = React.useMemo<PaletteOption[]>(() => [
    { id: DEFAULT_THEME_PALETTE, name: '默认', swatches: DEFAULT_SWATCHES[mode] },
    ...listPersonalThemePalettes().map((item) => ({ id: item.id, name: item.name, swatches: item[mode].swatches })),
  ], [mode])

  const handleSelect = React.useCallback((id: string) => {
    const next = normalizeThemePalette(id)
    if (isRemote || next === palette) return
    const previous = palette
    setPalette(next)
    updateThemePalette(next).catch(() => {
      setPalette(previous)
      toast.error('配色保存失败')
    })
  }, [isRemote, palette, setPalette])

  return (
    <div className="px-4 py-3 space-y-2" data-theme-palette-picker>
      <div>
        <div className={LABEL_CLASS}>配色</div>
        <div className={cn(DESCRIPTION_CLASS, 'mt-0.5')}>
          {isRemote ? '在桌面端切换配色；手机端显示当前配色' : '独立于明暗模式，浅色与深色各有一套'}
        </div>
      </div>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="配色">
        {options.map((option) => {
          const selected = option.id === palette
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={isRemote && !selected}
              data-palette-option={option.id}
              onClick={() => handleSelect(option.id)}
              className={cn(
                'relative flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-sm transition-colors',
                'disabled:cursor-not-allowed disabled:opacity-50',
                selected ? 'border-primary ring-1 ring-primary bg-primary/5' : 'border-border hover:bg-muted/50',
              )}
            >
              <span className="flex overflow-hidden rounded-md border border-border/60" aria-hidden="true">
                {option.swatches.map((color, index) => (
                  <span key={index} className="block size-5" style={{ backgroundColor: color }} />
                ))}
              </span>
              <span className="font-medium text-foreground">{option.name}</span>
              {selected && <Check className="size-3.5 text-primary" />}
            </button>
          )
        })}
      </div>
    </div>
  )
}
