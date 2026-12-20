# 个人版「配色」（theme palettes）

> 本文件是配色功能的 SSOT：格式、映射表、对比度、如何新增配色、上游接入点。变更历史见 [`changelog.md`](./changelog.md)（2026-12-13）。

## 1. 它是什么

- 设置新增独立字段 `themePalette`（`default` 或已注册的配色 id），与 `themeMode`（浅色/深色/跟随系统）**正交**：每个配色同时带浅色和深色两套变量，明暗模式照常切换。
- 2026-09-24 删除的旧「特殊风格」（`themeStyle` / `theme-*` 类）**没有恢复**：`normalizeThemeSettings` 仍把旧风格迁移为 `system/default`，`themeStyle` 恒为 `default`。
- 内置配色：**NieR: Automata**（`nier-automata`，`appearance: light`，浅色是米色、深色是暖灰）、**Nord**（`nord`，`appearance: dark`，Snow Storm / Polar Night）、**Tokyo Night**（`tokyo-night`，`appearance: dark`，Day / Night）与 **Swiss Ink**（`swiss-ink`，`appearance: light`，近白纸张 / 黑墨）。三套新增配色均使用 40 个必填 token，并保留与 NieR 相同的浅/深两套变量结构。
- 默认配色 = 不加任何类名/属性，界面与加入此功能前一致（单测 + harness `palette` 套件核对默认配色下的关键变量、计算样式与无任何残留标记）。`settings.json` 里默认配色不落盘（不写 `themePalette` 键）。
- 本次**不做**运行时从 `~/.proma/themes/` 导入；格式和校验器已按“将来可导入”设计（见 §3）。

## 2. 数据流

1. 设置：`AppSettings.themePalette?: string`。主进程 `settings-service` 读写时用 `personalThemePaletteSetting()` 归一化——未知/非法 id 回退 default，默认不落盘。
2. 渲染层：`renderer/lib/personal-theme-palette.ts`
   - `themePaletteAtom`（初始值取自 localStorage 缓存 `proma-theme-palette`，仅非默认才写入）；
   - `usePersonalThemePalette()`（挂在 `main.tsx` 的 `ThemeInitializer`）：从 `settings:get` 加载、监听 `settings:theme-settings-changed`（跨窗口同步，如快速任务面板）、随配色/明暗应用到 DOM；
   - `applyThemePaletteToDOM(id, isDark)`：幂等；在 `<html>` 上设置 `palette-<id>` 类、`data-theme-palette="<id>"`、`data-code-theme`（聊天代码块的 Shiki 主题）。模块加载时按缓存先应用一次，保证首批渲染的代码块拿到正确主题。
3. 首帧：`renderer/index.html` 的内联脚本在 React 加载前读取缓存并加类名，避免先闪默认配色。
4. CSS：`styles/personal-palettes.css`（手写：占位符、输入框代码块、查找高亮、手机终端控件）`@import` 生成的 `personal-palettes.generated.css`（变量集 `html.palette-<id>` 与 `html.palette-<id>.dark`，特异性高于 `:root`/`.dark`，所以只需覆盖变量）。`globals.css` 不改。
5. 终端：`usePersonalTerminalAppearance()` 订阅配色与明暗，桌面 `TerminalTabContent` 与手机 `PersonalRemoteTerminal` 更新 `terminal.options.theme`（不重建终端）；容器背景同步。
6. 代码块：见 §6。

手机 Web Remote：沿用 `settings:get` 读取（`themePalette` 不在敏感字段过滤范围内）；**`settings:update` 仍是 `denied`，没有放宽**，所以手机端配色选择控件只显示当前配色并禁用切换（在桌面端切换）。桌面发起的变更不会推送给手机（`settings:theme-settings-changed` 只发给其他窗口，不含主窗口自身，这是既有行为，`themeMode` 同样如此），手机刷新页面后生效；收到该事件时（例如来自快速任务窗口的改动）手机会实时更新（harness 用模拟事件覆盖）。

## 3. 通用 JSON 格式（version 1）

源文件放在 `apps/electron/src/renderer/themes/personal/<id>.json`：

```json
{
  "version": 1,
  "id": "nier-automata",
  "name": "NieR: Automata",
  "appearance": "light",
  "colors": { "canvas": "oklch(0.829796 0.031549 98.937)", "...": "..." },
  "variants": { "dark": { "canvas": "oklch(...)", "...": "..." } }
}
```

- `appearance` 说明 `colors` 是浅色还是深色；`variants` 必须且只能提供**另一套**（`light` 或 `dark`）。
- `id`：小写字母/数字/连字符的安全 slug（≤32，不能是 `default`），会进入 CSS 类名和 localStorage。
- 颜色只接受 `oklch(L C H)`（L 为 0–1 或百分比，C 为 0–0.5，可带 `deg`）、`#rgb`/`#rrggbb`、`rgb()`；v1 要求**不透明**（带 alpha 的拒绝）。其他任何字符串（`red`、`var()`、`url()`、`calc()`、带分号/花括号的注入等）一律拒绝；颜色先转成数值再输出，用户字符串不会原样进入 CSS。
- 必填 token 40 个（映射表与终端实际消费的），可选 token 21 个（已定义但应用暂无对应变量，接受并校验、不输出）；未知 token、未知顶层字段、缺必填项都会报错，错误一次性列出。
- 转换：oklch → OKLab → 线性 sRGB → sRGB（超出 sRGB 色域按通道裁剪，生成脚本会提示；NieR 只有浅色 `searchMatchBackground` 超出）→ HSL，输出 `H S% L%`（各 2 位小数），与项目现有 `--xxx: H S% L%` 变量格式一致；`rgb`/`hex` 走同一出口。
- 实现：`renderer/themes/personal-palette-format.ts`（纯函数，供生成脚本、单测、将来的运行时导入共用）。

### 生成方式：脚本生成并提交产物（而非构建期插件）

`bun scripts/personal/generate-theme-palettes.ts` 读取 `themes/personal/*.json`，校验后写出：

- `renderer/styles/personal-palettes.generated.css`
- `types/personal-theme-palettes.generated.ts`（注册表：id、名称、色块预览、终端颜色、代码块 Shiki 主题，供主进程/渲染层/手机共用）

选这种方式而不是在 vite/esbuild 里加构建期插件：不改任何构建配置（上游文件零改动）、主进程/preload/渲染层/web-preload 四条构建链都能直接 import 同一份 TS 注册表、产物是可审查的普通 diff；漂移由单测 `scripts/personal/generate-theme-palettes.test.ts` 兜底（产物与源 JSON 不一致就失败）。`--check` 参数只比较不写入。

## 4. 映射表（JSON token → CSS 变量）

映射条目有两种值契约（`format`）：`triplet`（默认，裸 HSL 三元组，由 `hsl(var(--x))` 消费，可带 ` / α`）和 `color`（完整颜色值 `hsla(...)`，由 `var(--x)` 直接消费）。`globals.css` 里值不是裸三元组的变量目前只有 `--stop-hover-bg`；单测逐个核对 `:root`/`.dark` 的值形态与映射的 `format`/`alpha` 一致，上游以后新增此类变量时会失败。

代码里的权威表是 `CSS_VARIABLE_MAP`（`personal-palette-format.ts`）；单测断言它覆盖 `globals.css` 中 `:root`/`.dark` 的**全部**颜色变量（几何、阴影、字号与跟随 `--primary` 的 `--tab-indicator` 除外），上游以后新增变量时该测试会失败，提醒补映射。

| CSS 变量 | JSON token | 说明 |
|---|---|---|
| `--background` | `chrome` | 窗口/页面底色 |
| `--foreground` | `text` | 正文 |
| `--sidebar-primary-foreground` | `sidebarForeground` | 侧栏主文字 |
| `--muted` / `--muted-foreground` | `muted` / `mutedForeground` | 弱背景与次要文字 |
| `--border` | `border` | |
| `--input` | `input` | 输入框边框 |
| `--ring` | `focus` | 聚焦环 |
| `--primary` / `--primary-foreground` | `accent` / `accentForeground` | JSON 的 `accent` 是主按钮色，对应 Proma 的 primary |
| `--secondary` / `--secondary-foreground` | `secondary` / `secondaryForeground` | |
| `--accent` / `--accent-foreground` | `accentSurface` / `accentSurfaceForeground` | Proma 的 accent 是悬停/强调底色，对应 JSON 的 `accentSurface` |
| `--destructive` | `errorForeground` | **有意用 `errorForeground` 而非 `error`**：`--destructive` 同时作文字色和按钮填充，`error` 作文字只有 3.35/3.76:1（浅/深），`errorForeground` 为 5.21/5.15:1；想改回 `error` 只需改映射表一行并重新生成 |
| `--destructive-foreground` | `accentForeground` | 危险按钮上的文字 |
| `--stop-hover-bg` | `errorSurface` | **完整颜色值契约**：消费者直接 `background-color: var(--stop-hover-bg)`，所以输出 `hsla(h, s%, l%, 1)` 而不是裸三元组。默认浅色是半透明红 `hsla(0,80%,60%,0.12)`，但 `errorSurface` 本身已是浅色实心底色，乘 0.12 在米色上几乎看不见，故保持不透明（与默认深色 `hsl(0,40%,18%)` 的不透明做法一致） |
| `--card` / `--card-foreground` | `surfaceRaised` / `text` | |
| `--popover` / `--popover-foreground`、`--dialog` / `--dialog-foreground` | `surfaceOverlay` / `text` | 弹出层与弹窗同用 `surfaceOverlay` |
| `--content-area`、`--tab-surface` | `canvas` | 主内容区与选中标签 |
| `--sidebar-surface` | `sidebar` | |
| `--tabbar-surface` | `toolbar` | 未选中标签栏 |
| `--sidebar-control-surface` / `-hover` | `sidebarControlSurface` / `sidebarRowHover` | |
| `--sidebar-control-stroke` | `sidebarBorder`（α 0.6） | |
| `--input-surface` | `messageSurface` | 输入区 |
| `--tooltip` / `--tooltip-foreground` | `messageAction` / `messageActionForeground` | 工具提示取“反色按钮”配对 |
| `--tooltip-muted` | `border` | |
| `--code-bg` | `codeBackground` | |
| `--dashed-border` / `-hover` | `text`（α 0.35 / 0.5） | 与默认的 9% 前景色 α 语义一致 |
| `--palette-code-foreground` | `codeForeground` | 配色专用变量：输入框内代码块文字 |
| `--palette-placeholder` | `placeholder` | 配色专用：`::placeholder` |
| `--palette-search-match-bg/-fg`、`--palette-search-match-active-bg/-fg` | `searchMatch*` 四项 | 配色专用：预览查找高亮 |
| 终端 xterm 主题 | `terminalBackground/Foreground/Cursor/Selection/Scrollbar/ScrollbarHover` | 不进入 CSS 变量，见 §5 |

### 未使用的 token（格式已定义并校验，应用暂无对应变量）

`toolbarForeground`、`toolbarBorder`、`toolbarControl`、`toolbarControlForeground`、`toolbarControlHover`（没有“工具栏”变量；标签栏走 `--tabbar-surface`）、`surface`、`textMuted`（与 `mutedForeground` 取值相同，次要文字统一走 `--muted-foreground`）、`secondaryLabel`、`iconMuted`、`error`（见上，`--destructive` 用了 `errorForeground`）、`warning`、`warningForeground`、`warningSurface`、`update`、`updateForeground`、`updateSurface`（应用没有对应语义变量，使用 Tailwind 固定色）、`messageForeground`、`messageActionHover`（按钮悬停由 `hover:bg-primary/90` 的透明度实现）、`sidebarMutedForeground`（侧栏次要文字走 `--muted-foreground`，对比度见 §7）、`sidebarRowActive`、`sidebarRowSelected`（选中行由 `bg-primary/10` 实现）。共 21 个，均为可选 token。

## 5. 终端

- 桌面 `components/tabs/TerminalTabContent.tsx` 与手机 `components/personal/PersonalRemoteTerminal.tsx`：非默认配色下 xterm 主题使用 `terminalBackground/Foreground/Cursor/Selection`（选区背景）与 `terminalScrollbar/Hover`（xterm 滚动条滑块背景/悬停/按下），容器背景同步；切换配色或明暗时通过 `terminal.options.theme` 实时更新已打开的终端（桌面经另一窗口改设置、手机经 `settings:theme-settings-changed` 均验证，不重建终端）。
- 默认配色下传入的仍是原有常量主题（引用不变），行为与改动前一致。
- **ANSI 16 色沿用 xterm 默认（Tango）**——JSON v1 没有 ANSI 字段。在 NieR 浅色终端（米色底）上，`white`/`brightWhite`/`brightYellow`/`brightGreen`/`brightCyan` 等 11 个颜色对比度 <3，见 §7；深色底上 `black`/`red`/`blue`/`magenta`/`brightBlack` <3。要解决需给格式加可选 `ansi` 字段（建议作为后续项，由用户决定）。
- 手机终端输入区原本写死 zinc 深色，配色下由 `personal-palettes.css` 改用主题变量。

## 6. 代码块

- 聊天代码块（`packages/ui` 的 `CodeBlock`）默认永远是“深色代码底 + `github-dark`”（浅色模式也是）。NieR 浅色的 `codeBackground` 是米色，沿用 `github-dark` 会不可读，所以配色元数据里按 `codeBackground` 亮度选 Shiki 主题：亮底用 `github-light-high-contrast`，暗底用 `github-dark`；`data-code-theme` 由渲染层写到 `<html>`，`CodeBlock` 用 `usePersonalCodeTheme()` 订阅（默认配色无该属性，`theme` 为 `undefined`，走原默认）。
- 为什么选 high-contrast 而不是 `github-light`：`github-light` 为纯白底设计，在 NieR 米色代码底上用真实样例（TS + Python）着色，126 个 token 里 46 个 <3:1、78 个 <4.5:1；`github-light-high-contrast` 只有 2 个 <3:1（注释色）、8 个 <4.5:1。（`one-light`、`solarized-light`、`vitesse-light`、`catppuccin-latte` 等更差。）所需主题已加入 `packages/core` 的 `DEFAULT_THEMES`（一个主题名）。
- 输入框内代码块（`.tiptap pre`）、预览查找高亮也按配色取色（`personal-palettes.css`）。
- **未处理（限制）**：Diff/预览区（`@pierre/diffs`，主题 `one-light`/`one-dark-pro`，自带背景）、`LiveMarkdownPreview`/Markdown 编辑器内的代码块（按 `.dark` 选 `github-light`/`github-dark`）、Mermaid 仍按明暗模式取色，不跟随配色；白底的 `one-light` 块在米色页面上会偏亮但可读。

## 7. 对比度（WCAG 2.x）

由 `bun scripts/personal/theme-palette-contrast.ts [id]` 生成，只读、不改色。判定：正文类 <4.5 标“不达标”；次要文字/占位符 <3 标“不达标”、3–4.5 标“弱”。这里的“不达标”只是报告，**没有擅自改色**，由用户决定。

### NieR: Automata

| 项目 | 浅色 | 深色 | 判定 |
|---|---|---|---|
| 正文 / 内容区（--foreground on --content-area） | 9.76 | 8.61 | 达标 |
| 正文 / 窗口背景（--foreground on --background） | 9.76 | 8.61 | 达标 |
| 正文 / 卡片（--card-foreground on --card） | 10.28 | 7.24 | 达标 |
| 正文 / 弹出层与弹窗（--popover-foreground on --popover/--dialog） | 10.94 | 6.70 | 达标 |
| 正文 / 输入区（--foreground on --input-surface） | 8.98 | 7.79 | 达标 |
| 次要文字 / 内容区（--muted-foreground on --content-area） | 5.21 | 5.56 | 达标 |
| 次要文字 / 卡片（--muted-foreground on --card） | 5.48 | 4.67 | 达标 |
| 次要文字 / 弱背景（--muted-foreground on --muted） | 4.63 | 4.52 | 达标 |
| 次要文字 / 侧栏（--muted-foreground on --sidebar-surface） | 4.54 | 6.10 | 达标 |
| 次要文字 / 输入区（--muted-foreground on --input-surface） | 4.79 | 5.03 | 达标 |
| 占位符 / 输入区（placeholder on --input-surface） | 4.78 | 5.72 | 达标 |
| 占位符 / 内容区（placeholder on --content-area） | 5.20 | 6.32 | 达标 |
| 侧栏文字（--sidebar-primary-foreground on --sidebar-surface） | 8.51 | 9.46 | 达标 |
| 侧栏文字 / 悬停行（… on --sidebar-control-surface-hover） | 7.88 | 8.14 | 达标 |
| 侧栏文字 / 控件（… on --sidebar-control-surface） | 7.70 | 8.14 | 达标 |
| 侧栏次要文字（sidebarMutedForeground on sidebar，token 未被应用使用） | 4.54 | 5.28 | 达标 |
| 主按钮文字（--primary-foreground on --primary） | 11.47 | 8.61 | 达标 |
| 次按钮文字（--secondary-foreground on --secondary） | 8.69 | 7.01 | 达标 |
| 悬停/强调背景文字（--accent-foreground on --accent） | 8.69 | 7.01 | 达标 |
| 危险按钮文字（--destructive-foreground on --destructive） | 6.12 | 5.15 | 达标 |
| 错误文字 / 内容区（--destructive 作文字色 on --content-area） | 5.21 | 5.15 | 达标 |
| 错误文字 / 卡片（--destructive on --card） | 5.49 | 4.33 | 深色不达标 <4.5 |
| 错误文字 / 侧栏（--destructive on --sidebar-surface） | 4.54 | 5.66 | 达标 |
| 错误文字 / 错误底色（--destructive on --stop-hover-bg） | 4.58 | 4.59 | 达标 |
| [对照] error token 作文字 / 内容区（未被应用使用） | 3.35 | 3.76 | 浅色不达标 <4.5；深色不达标 <4.5 |
| [对照] 危险按钮文字用 error 作填充（未被应用使用） | 3.93 | 3.76 | 浅色不达标 <4.5；深色不达标 <4.5 |
| Tooltip 文字（--tooltip-foreground on --tooltip） | 11.47 | 8.61 | 达标 |
| Tooltip 次要文字（--tooltip-muted on --tooltip） | 6.10 | 5.29 | 达标 |
| 代码文字（codeForeground on codeBackground） | 9.17 | 7.72 | 达标 |
| 查找高亮（searchMatchForeground on searchMatchBackground） | 13.37 | 4.48 | 深色不达标 <4.5 |
| 当前查找高亮（…Active） | 8.38 | 8.38 | 达标 |
| 终端前景（terminalForeground on terminalBackground） | 9.76 | 9.09 | 达标 |
| 终端选区上的前景（terminalForeground on terminalSelection） | 7.03 | 6.20 | 达标 |

终端默认 ANSI 16 色（xterm 默认值）在终端背景上的对比度（<3 的色名）：

- 浅色：green 2.10、yellow 1.49、cyan 2.09、white 1.15、brightRed 2.48、brightGreen 1.04、brightYellow 1.36、brightBlue 1.65、brightMagenta 1.95、brightCyan 1.05、brightWhite 1.45
- 深色：black 1.15、red 2.47、blue 2.45、magenta 2.21、brightBlack 1.99

代码块：真实代码样例（TS + Python）经 Shiki 着色后，各前景色在 codeBackground 上的对比度（按 token 出现次数统计）：

- 浅色（github-light-high-contrast）：126 个 token，<4.5 有 8 个，<3 有 2 个；低于 4.5 的颜色：#66707b 2.81×2、#622cbc 4.49×6
- 深色（github-dark）：126 个 token，<4.5 有 2 个，<3 有 2 个；低于 4.5 的颜色：#6a737d 2.70×2

要点（NieR，当前映射）：

- 正文、侧栏、按钮、tooltip、终端前景全部 ≥4.5；次要文字最低 4.52（深色弱背景）；占位符最低 4.78。
- **深色 `--destructive` 文字在卡片上 4.33（<4.5）**；深色查找高亮 4.48（<4.5，边缘）。其余达标。
- 若 `--destructive` 改用 `error`（JSON 原本的错误色），文字对比度降到 3.35/3.76、危险按钮 3.93/3.76，全部不达标，所以映射用了 `errorForeground`（带 `[对照]` 的两行就是这个对照）。
- 代码块：Shiki 注释色（`#66707b`/`#6a737d`）在两套底色上 <3（注释本意较淡）。
- 终端默认 ANSI 色在浅色米色终端底上多数偏淡，见上方列表。

### Nord

| 项目 | 浅色 | 深色 | 判定 |
|---|---:|---:|---|
| 正文 / 内容区 | 10.84 | 10.84 | 达标 |
| 次要文字 / 内容区 | 6.40 | 5.77 | 达标 |
| 次要文字 / 卡片 | 6.87 | 4.65 | 达标 |
| 占位符 / 输入区 | 5.94 | 5.11 | 达标 |
| 侧栏文字 | 10.26 | 12.65 | 达标 |
| 主按钮文字 | 4.75 | 7.29 | 达标 |
| 危险按钮文字 | 6.00 | 6.89 | 达标 |
| 错误文字 / 卡片 | 6.44 | 4.75 | 达标 |
| Tooltip 次要文字 | 8.06 | 7.49 | 达标 |
| 代码文字 | 10.26 | 12.15 | 达标 |
| 查找高亮 | 8.00 | 8.73 | 达标 |
| 终端前景 / 背景 | 10.53 | 12.48 | 达标 |
| 终端选区上的前景 | 8.06 | 7.49 | 达标 |

### Tokyo Night

| 项目 | 浅色 | 深色 | 判定 |
|---|---:|---:|---|
| 正文 / 内容区 | 8.90 | 10.59 | 达标 |
| 次要文字 / 内容区 | 5.49 | 5.83 | 达标 |
| 次要文字 / 卡片 | 6.00 | 4.58 | 达标 |
| 占位符 / 输入区 | 4.95 | 5.05 | 达标 |
| 侧栏文字 | 8.11 | 11.15 | 达标 |
| 主按钮文字 | 4.93 | 7.15 | 达标 |
| 危险按钮文字 | 7.16 | 8.58 | 达标 |
| 错误文字 / 卡片 | 6.34 | 6.40 | 达标 |
| Tooltip 次要文字 | 6.20 | 7.13 | 达标 |
| 代码文字 | 8.11 | 11.03 | 达标 |
| 查找高亮 | 6.58 | 8.32 | 达标 |
| 终端前景 / 背景 | 8.42 | 11.25 | 达标 |
| 终端选区上的前景 | 6.20 | 7.13 | 达标 |

### Swiss Ink

| 项目 | 浅色 | 深色 | 判定 |
|---|---:|---:|---|
| 正文 / 内容区 | 17.47 | 16.42 | 达标 |
| 次要文字 / 内容区 | 6.99 | 6.83 | 达标 |
| 次要文字 / 卡片 | 7.50 | 5.77 | 达标 |
| 占位符 / 输入区 | 6.33 | 6.12 | 达标 |
| 侧栏文字 | 16.28 | 15.37 | 达标 |
| 主按钮文字 | 4.86 | 5.78 | 达标 |
| 危险按钮文字 | 7.96 | 8.44 | 达标 |
| 错误文字 / 卡片 | 7.96 | 7.13 | 达标 |
| Tooltip 次要文字 | 12.10 | 10.99 | 达标 |
| 代码文字 | 16.28 | 15.84 | 达标 |
| 查找高亮 | 12.97 | 13.41 | 达标 |
| 终端前景 / 背景 | 16.70 | 16.83 | 达标 |
| 终端选区上的前景 | 12.10 | 10.99 | 达标 |

三套新增配色的完整报告由 `bun scripts/personal/theme-palette-contrast.ts <id>` 生成；正文、按钮、错误文字、Tooltip 次要文字、代码文字、查找高亮以及终端前景/选区全部达到 ≥4.5:1。代码块报告中仅记录 Shiki 主题自身的注释色低于 4.5:1；终端 ANSI 16 色仍沿用 xterm 默认值，按现有格式限制不计入配色 token 验收。

## 8. 如何新增配色

1. 把 JSON（格式 v1，浅色/深色两套，40 个必填 token）放进 `apps/electron/src/renderer/themes/personal/<id>.json`。
2. `bun scripts/personal/generate-theme-palettes.ts`（校验失败会列出全部问题）。
3. `bun scripts/personal/theme-palette-contrast.ts <id>`：检查对比度，必要时与作者确认。
4. `bun test apps/electron/src/renderer apps/electron/src/types scripts/personal/generate-theme-palettes.test.ts`。
5. 重新打包即可：设置页的色块选项、终端主题、代码块主题都来自生成的注册表，不需要改其他代码。
6. 若 `globals.css` 的 `:root`/`.dark` 新增了颜色变量，`personal-palette-format.test.ts` 的“全集覆盖”测试会失败——在 `CSS_VARIABLE_MAP` 里补映射（必要时给格式加 token）。

## 9. 测试与回归

- 单测（共 82 项）：`personal-palette-format.test.ts`（oklch→HSL 已知值、非法颜色拒绝、JSON 校验、映射完整性与 `globals.css` 全集覆盖、sRGB 色域）、`types/personal-theme-palette.test.ts`（归一化：未知 id 回退）、`renderer/lib/personal-theme-palette.test.ts`（DOM 应用幂等、终端主题）、`scripts/personal/generate-theme-palettes.test.ts`（产物未过期）。
- harness（仅 `.proma-dev-fixture`）：`desktop:palette`、`iphone:palette`（`scripts/personal/mobile-palette-suite.mjs`）——浅/深 × 默认/NieR 的计算样式（CSS 变量、body 背景、侧栏/输入区背景、正文颜色、代码块背景与 Shiki 关键字颜色）、刷新保持、未知 id 回退、`settings:update` 仍被拒绝、桌面设置页选择控件只读显示当前配色、模拟主题事件的实时更新、手机终端随配色/明暗实时更新；在 fixture 设置里读-改-写并在 `finally` 恢复。用 `mobile-preview.sh test desktop:palette iphone:palette` 运行；fixture 默认套件已包含它们。
- 手工：真实桌面窗口经临时 CDP 验证设置页点击切换、持久化、跨窗口同步、桌面终端实时更新（临时脚手架，未提交）。

## 10. 上游文件接入点

新逻辑都在 personal 模块（`personal-*`、`themes/`、`scripts/personal/`）；上游文件只加最小 hook：

| 文件 | 改动 |
|---|---|
| `types/settings.ts` | `AppSettings.themePalette?` 字段（+2 行） |
| `main/lib/settings-service.ts` | 读/写时归一化 `themePalette`（+3 行，含 1 行 import） |
| `main/ipc.ts` | 主题变更条件与广播负载带上 `themePalette`（+2/-1 行） |
| `preload/index.ts` | 广播负载类型加可选 `themePalette`（3 处类型，+3/-3） |
| `renderer/main.tsx` | 引入 `personal-palettes.css`、在 `ThemeInitializer` 调 `usePersonalThemePalette()`（+5 行） |
| `renderer/index.html` | 首帧脚本读缓存加 `palette-<id>` 类（+7 行） |
| `renderer/components/settings/AppearanceSettings.tsx` | 渲染 `<PersonalThemePalettePicker />`（+4 行） |
| `renderer/components/tabs/TerminalTabContent.tsx` | xterm 主题与容器样式取自 `usePersonalTerminalAppearance`（+18/-7） |
| `renderer/components/personal/PersonalRemoteTerminal.tsx` | 同上（个人版文件，+15/-3） |
| `packages/ui/src/code-block/CodeBlock.tsx` | 读取 `usePersonalCodeTheme()` 传给 `highlightToTokens`（+8/-4） |
| `packages/core/src/highlight/shiki-service.ts` | `DEFAULT_THEMES` 增加 `github-light-high-contrast`（1 行） |
| `scripts/personal/mobile-harness.mjs`、`mobile-preview.sh` | 注册 `palette` 套件、fixture 默认套件与结果摘要（各 1–3 行） |

## 11. 已知限制

- ANSI 16 色未随配色调整（见 §5）。
- Diff/预览/Markdown 编辑器/Mermaid 里的代码高亮不跟随配色（见 §6）。
- 手机端不能切换配色；桌面发起的改动不会推送给手机，需刷新页面（既有的 `themeMode` 同样如此）。
- 21 个 token（`error`、`warning*`、`update*` 等）暂未被应用使用（见 §4）。
- 不支持运行时导入；校验器与格式已就绪。
- 浅色 `searchMatchBackground`（`oklch(0.915 0.11 85)`）超出 sRGB 色域，已按通道裁剪。
- 毛玻璃：主窗口使用 `vibrancy: 'under-window'`，但 `html/body/#root` 背景是不透明的 `hsl(var(--background))`，配色下与默认一致；真实窗口截图验证视觉正常。
