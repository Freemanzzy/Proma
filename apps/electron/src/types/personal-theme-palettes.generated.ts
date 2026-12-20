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
  },
  {
    "id": "nord",
    "name": "Nord",
    "appearance": "dark",
    "light": {
      "swatches": [
        "#eceff4",
        "#e5e9f0",
        "#2e3440",
        "#4a6b96"
      ],
      "terminal": {
        "background": "#e8ecf2",
        "foreground": "#2e3440",
        "cursor": "#2e3440",
        "selectionBackground": "#c8d0df",
        "scrollbarSliderBackground": "#c8d0df",
        "scrollbarSliderHoverBackground": "#aab5c6"
      },
      "codeTheme": "github-light-high-contrast"
    },
    "dark": {
      "swatches": [
        "#2e3440",
        "#242933",
        "#eceff4",
        "#88c0d0"
      ],
      "terminal": {
        "background": "#252a34",
        "foreground": "#eceff4",
        "cursor": "#eceff4",
        "selectionBackground": "#434c5e",
        "scrollbarSliderBackground": "#434c5e",
        "scrollbarSliderHoverBackground": "#5e81ac"
      },
      "codeTheme": "github-dark"
    }
  },
  {
    "id": "swiss-ink",
    "name": "Swiss Ink",
    "appearance": "light",
    "light": {
      "swatches": [
        "#f7f7f5",
        "#efefed",
        "#121211",
        "#c94412"
      ],
      "terminal": {
        "background": "#f2f2ee",
        "foreground": "#121211",
        "cursor": "#121211",
        "selectionBackground": "#d0d0ca",
        "scrollbarSliderBackground": "#d0d0ca",
        "scrollbarSliderHoverBackground": "#a9a9a0"
      },
      "codeTheme": "github-light-high-contrast"
    },
    "dark": {
      "swatches": [
        "#141413",
        "#1b1b19",
        "#f2f2ee",
        "#f06436"
      ],
      "terminal": {
        "background": "#111110",
        "foreground": "#f2f2ee",
        "cursor": "#f2f2ee",
        "selectionBackground": "#353530",
        "scrollbarSliderBackground": "#353530",
        "scrollbarSliderHoverBackground": "#696961"
      },
      "codeTheme": "github-dark"
    }
  },
  {
    "id": "tokyo-night",
    "name": "Tokyo Night",
    "appearance": "dark",
    "light": {
      "swatches": [
        "#e6e7ed",
        "#dcdde4",
        "#343b58",
        "#246ed4"
      ],
      "terminal": {
        "background": "#e0e1e8",
        "foreground": "#343b58",
        "cursor": "#343b58",
        "selectionBackground": "#c0c2ce",
        "scrollbarSliderBackground": "#c0c2ce",
        "scrollbarSliderHoverBackground": "#9098b7"
      },
      "codeTheme": "github-light-high-contrast"
    },
    "dark": {
      "swatches": [
        "#1a1b26",
        "#15161f",
        "#c0caf5",
        "#7aa2f7"
      ],
      "terminal": {
        "background": "#14151e",
        "foreground": "#c0caf5",
        "cursor": "#c0caf5",
        "selectionBackground": "#323852",
        "scrollbarSliderBackground": "#323852",
        "scrollbarSliderHoverBackground": "#565f89"
      },
      "codeTheme": "github-dark"
    }
  }
]
