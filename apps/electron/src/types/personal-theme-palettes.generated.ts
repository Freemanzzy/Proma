// 由 scripts/personal/generate-theme-palettes.ts 从 renderer/themes/personal/*.json 生成，勿手改。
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

export const PERSONAL_THEME_PALETTES: readonly PersonalThemePaletteMeta[] = [
  {
    "id": "nier-automata",
    "name": "NieR: Automata",
    "appearance": "light",
    "light": {
      "swatches": [
        "#ccc8b1",
        "#bfbba4",
        "#211f1b",
        "#211f1b"
      ],
      "terminal": {
        "background": "#ccc8b1",
        "foreground": "#211f1b",
        "cursor": "#211f1b",
        "selectionBackground": "#aeaa93",
        "scrollbarSliderBackground": "#aaa691",
        "scrollbarSliderHoverBackground": "#96926f"
      },
      "codeTheme": "github-light-high-contrast"
    },
    "dark": {
      "swatches": [
        "#2f2d26",
        "#282620",
        "#d1cdb7",
        "#d1cdb7"
      ],
      "terminal": {
        "background": "#2b2923",
        "foreground": "#d1cdb7",
        "cursor": "#d1cdb7",
        "selectionBackground": "#45433a",
        "scrollbarSliderBackground": "#403e35",
        "scrollbarSliderHoverBackground": "#4c4a40"
      },
      "codeTheme": "github-dark"
    }
  }
]
