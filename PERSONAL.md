# Proma 个人版 SSOT

## 当前状态概览

### 基线
- 上游：`proma-ai/Proma`；个人 Fork：`Freemanzzy/Proma`。
- 基线正式 tag：`v0.19.58`（`f20943edd047ecdc929df67de9412d6e58cd4312`）；应用 version 始终等于所跟随的官方 tag。Electron 原则上跟随官方 tag，**例外（用户 2026-11-14 决定）**：官方大概率不再更新，个人版可在**当前 Electron 大版本内**自行升级补丁版以获得 Chromium/V8/Node 安全修复（当前 `43.8.13`，内置 Node 24.22.3，官方 v0.19.58 为 `43.2.0`）；跨大版本升级须单独立项、经用户批准。周检 Automation（`07439dfd`）第 10 步监测补丁版与内置 Node。
- 当前主线：`personal`；正式安装版为 `a112658c`（2027-01-02，安装结果见 `handoff/install-result-2027-01-02.md`）。已验证未发布的分支见 [`docs/personal/backlog.md`](./docs/personal/backlog.md)。
- 最新已验证基线：2026-10-01 `personal` 全量 `bun test` 676 pass / 0 fail（打包日志）；待合入分支 `fix/mobile-dedupe-20261001` 为 678 pass / 0 fail。

## 与上游的差异

- 个人版不再注册自定义和系统级全局快捷键（2026-12-31，已合入）。发送方式移至通用设置，文件菜单按需创建快速任务，保留标准编辑、语音按钮和鼠标操作。旧快捷键设置不读取、不主动清理。

- 桌面消息宽表格横向滚动（2026-12-31，已合入）：`MessageResponse` 为每张表格提供独立的底部滚动条，Web Remote 沿用原有表格渲染。

- 修复 `CodeBlock` 流式高亮卸载触发 `TypeError: Illegal invocation`（2026-12-30，功能分支）：`packages/ui/src/code-block/throttled-latest.ts` 新增 `createGlobalThrottleClock()` 以闭包包裹 `Date.now` / `globalThis.setTimeout` / `globalThis.clearTimeout` 并在 `cancel()` 先清空引用，替换 `CodeBlock.tsx` 此前直接传入未绑定 `clearTimer: clearTimeout` 的写法，根治代码块在 80ms 流式节流窗口内卸载时因 Chromium WebIDL receiver 校验失败触发组件/整窗异常的问题（由 `74028b03` 渲染诊断实证捕获 4 次，其中 1 次命中顶层 `PersonalAppErrorBoundary`）。详见 changelog 同日记录。

- `piEntryBindings` 单会话外置存储与桌面列表 IPC 瘦身（2026-12-28，功能分支）：独立模块 `personal-pi-bindings-store.ts` 将高频更新且体积占比 ~62.6% 的 `piEntryBindings` 从 `agent-sessions.json` 迁出到单会话 sidecar 文件（`~/.proma/agent-sessions/<sessionId>.pi-bindings.json`，紧凑原子 JSON，首次读取自动平滑迁移，删除与工作区迁移成功后同步清理），Pi 每轮更新通过 `mergeAgentSessionPiEntryBindings` 仅重写单会话小文件，不再触碰全局索引；同时桌面端 `LIST_SESSIONS` / `LIST_ACTIVE_SESSIONS` / `LIST_ARCHIVED_SESSIONS` / `FORK_SESSION` 与 Web Remote 同口径剥离 `piEntryBindings`、`delegationGoal`、`piSessionFile`，并新增桌面按需布尔查询通道 `agent:has-pi-entry-binding`（`channel-policy.ts` 显式分级 `denied`）供 `AgentHistorySelectionLayer` 点击探索分支时调用。详见 changelog 同日记录。

- 会话索引写盘放大治理与 APFS CoW 备份（2026-12-28，功能分支）：独立模块 `personal-safe-file-write.ts` 与 `personal-session-index-writer.ts` 优化 `safe-file.ts` 与 `agent-session-manager.ts` 的大索引持久化路径。`writeJsonFileAtomic` 的 `.bak` 备份改用不可预测独占临时文件 + `COPYFILE_FICLONE | COPYFILE_EXCL` 零物理写入 CoW 克隆（不支持时回退 `COPYFILE_EXCL` 普通拷贝）+ `renameSync`，并支持可选紧凑 JSON 与 `.bak` 刷新节流；`agent-sessions.json` 使用紧凑 JSON（与上游 JSON Schema 完全兼容）、5 分钟 `.bak` 节流以及 2.5s 防抖 / 10s 最长等待的高频元数据合并写盘（创建/删除/移动/工作区或隔离边界变更保持即时同步，`before-quit` 与 `will-quit` 强制同步 flush）。详见 changelog 同日记录。

- 渲染进程错误诊断与顶层 ErrorBoundary 防白屏（2026-12-28，功能分支）：独立模块 `personal-renderer-diagnostics.ts`（main/renderer/types）与 `PersonalErrorBoundary.tsx` 补齐桌面渲染层可观测性与防白屏兜底。主进程监听 `console-message`（仅 error 级，跳过内部前缀防重）与窗口 `unresponsive`/`responsive` 时长并经脱敏写入 `main.log`；桌面专用 IPC `personal-renderer-diagnostics:report-error` 严格解析并校验 `file:` / `http://127.0.0.1:5173` 来源（Web Remote 分级为 `denied`）；渲染层注册全局 `error` / `unhandledrejection` 去重上报，`main.tsx` 根部新增 `PersonalAppErrorBoundary`（出错时呈现带错误摘要与恢复/重载按钮的降级页而非卸载 `#root` 白屏），`AppShell.tsx` 为 `LeftSidebar` 与 `RightSidePanel` 增加局部 `PersonalPanelErrorBoundary` 隔离，`TabErrorBoundary` 同步上报错误摘要。详见 changelog 同日记录。

- Codex Computer Use 桌面原生工具（2026-12-26，功能分支）：独立 `personal-computer-use*` 模块按需托管官方签名 `codex app-server --stdio`，直调 `proma_cua`（ChatGPT `cua_node` + `@oai/sky/service`），只开放 `computer` 桌面面，可通过 `cua.getApp(...)` 操作紫鸟客户端/紫鸟浏览器、Chrome 等独立浏览器窗口，不开放内置 `cua.getBrowser()` 或额外 LLM 调用。严格校验 App 访问审批并自动批准持久化，拒绝录音与其他审批；截图轻量落盘，工具文本折叠时仍展示缩略图并可点开放大，历史按需读取原图。仅交互主会话与协作子 Agent 获得 `CodexComputerUse`；confined、Automation、外部 Bridge 与未知来源均拒绝。通用设置持久化 `codexComputerUseEnabled`（默认开启），显示本机组件检测状态；关闭立即回收进程，运行时再次校验开关。每会话隔离 thread 与 JS 调用队列，Stop/Interrupt 通知收束回合，15 分钟空闲或退出时按进程组非阻塞清理；工具图片复用既有校验与上下文预算管线。3 个设置 IPC 在 Web Remote 均为 denied，提示词仅在实际暴露工具时插入静态文案。详见 changelog 同日记录。

- 全局规则文件 `GLOBAL_AGENTS.md`（2026-12-21，2026-12-24 补充 UI 入口）：新增独立模块 `apps/electron/src/main/lib/personal-global-agents.ts` 与通道定义 `apps/electron/src/types/personal-global-agents.ts`。运行期在非受限（`!confined`）工作区运行 Agent 时，只读加载当前配置目录下的可选文件 `<configDir>/GLOBAL_AGENTS.md`（正式版为 `~/.proma/GLOBAL_AGENTS.md`，与 dev 目录自动隔离），经 `openRegularFileSync` 非阻塞打开 + 64 KiB 有界读取 + NUL 字节检测与空白跳过，并前置到工作区/项目 `AGENTS.md` 之前随 `projectInstructionFiles` 静态注入 `<project_context>`（字节稳定、不破坏 Prompt Cache）；外部受限工作区（`confined`）直接短路不触碰文件系统。界面侧在「项目记忆」（`WorkspaceMemoryTab.tsx`）左侧顶部为非受限工作区展示 `GLOBAL_AGENTS.md` 入口，支持查看、创建、防抖自动保存、乐观锁冲突保护与在 Finder 中显示；读写共用 64 KiB 上限、NUL 拒绝、符号链接保护与 `writeTextFileAtomic` 原子写入，并经 `agent:personal-read-global-agents-md`（`workspace` 范围）与 `agent:personal-write-global-agents-md`（`confirm` 一次性确认 + `workspace` 范围）接入 Web Remote 通道分级；回退上游安全忽略该文件。

- 全模型准确上下文窗口与全局 400K 自动压缩上限（2026-12-20，功能分支）：基于真实渠道二分探测结果，在 `packages/shared/src/utils/context-window.ts` 将反重力 Gemini 4 / Helium 文本模型（排除图像/`nano-banana`）识别为 `1,000,000`、Codex GPT-5.6 / GPT-6 输入上限更新为 `920,000`（原 `372,000`）、Grok 4.5–4.7 统一为 `500,000`；在 `~/.proma/personal-settings.json` 持久化 `autoCompactionCap400k`（默认开启，损坏配置读取回退、写入拒覆盖），通过 `agent-orchestrator.ts` 对窗口大于 500K 的模型统一在 400K 触发自动压缩（飞书 120K 与小窗模型 80% 仍优先生效）；`GeneralSettings.tsx` 增加设置开关，`ContextUsageBadge.tsx` 实时同步并显示自动压缩阈值，`channel-policy.ts` 允许 Web Remote 只读同步该开关。

- `subagent-dispatch` 工具层写前门禁与委派红线守卫（2026-12-20，功能分支）：在 `personal-delegation-checkpoint.ts`、`personal-delegation-policy.ts`、`pi-agent-adapter.ts` 与 `agent-collaboration-tools.ts` 中实现 0 Prompt Cache 损耗的工具层门禁：主会话首次对代码文件（自动豁免 `.md`/`.txt`/Vault/`plan/`/`memory/`/`.context/` 等非代码文件）调用 `edit`/`write` 前，必须先委派或调用 `confirm_self_execution` 显式声明自做理由；软提醒阈值从 20 次降为 10 次并覆盖无编辑的长工具链；`delegate_agent`/`delegate_agents` 强制显式传入 `channelId`/`modelId` 并拦截已停用的纯 `claude-*` 模型（默认豁免 `claude-fable-5-dd-*` 等 GPT/DeepSeek 别名），同时在 `startDelegation` 与批量校验阶段按最终解析模型复核防止 `requireExplicitModel: false` 绕过；`wait_for_delegations` 对所有已结束（含失败/取消/中断）委派返回非阻塞 `codex-code-review` 提示。日志脱敏仅记录事件名、短会话 ID 与工具名，不写路径或理由。

- 定时任务对话切换模型（2026-12-20，功能分支）：新增 `adapters/automation-model.ts`，为 `mcp__automation__` 扩展 `list_models`、`batch_update_models`，并在 `list_automations`/`get_automation` 补充 `channelName`/`modelName`/`channelAvailable`/`modelAvailable`，支持 `create_automation`/`update_automation` 指定并校验渠道与模型（禁止定时任务自动执行与协作子 Agent 修改模型）；模型变化时清空 `lastSessionId` 且调度器核对旧会话模型一致性，防止 `daily`/`reuse` 复用旧模型会话；同步更新内嵌 `automation` Skill（`1.0.15`）。无持久化格式或前端改动，详见 changelog 同日记录。

- T3 OAuth 自动续约与启动降噪（2026-12-18，功能分支）：首次手动授权后，default:t3 在启动/每 12 小时且距到期不足 3 天时，以本机 pairing + PKCE 自动续约 Supervised 的 read/operate；Stop 401/过期可续约并重试一次，合计限时 30 秒，不阻塞 Stop。正常既有回环 HTTP `/mcp` 条目不再 WARN；异常配置仍保守拒绝。开关、失败回退与安全边界见 [`t3-watch.md`](./docs/personal/t3-watch.md)。

- T3 用户 Stop 同步（2026-12-18，功能分支）：显式桌面/手机 Stop 异步中断本会话已登记的运行中线程并撤销监视与待发通知（含未投递的在途启动）；桌面窗口轻量提示结果；disabled MCP 仅存 OAuth 凭据，支持严格回环 HTTP 授权。配置、安全边界与安装后用户授权见 [`t3-watch.md`](./docs/personal/t3-watch.md)。

- Agent 陈旧队列与运行生命周期修正（2026-12-18，功能分支）：手动消息迭代器的错误/超时出口先关闭并排空底层 query；队列拒绝只表示消息未接收，只有 adapter 确认无活跃或清理中的 query 且代际仍匹配时才释放旧槽位。准入、运行快照与 Stop 同时参考 adapter；两个 Pi adapter 禁止同会话重叠 query。策略在 `personal-agent-run-state.ts`，上游文件仅接入生命周期钩子；无持久化格式变化，详见 changelog 同日记录。

- T3 线程自动回报（2026-12-18，功能分支）：Pi `t3_watch` 登记后由主进程异步监视，复用会话空闲合并唤醒；默认开启，限制、开关与持久化见 [`t3-watch.md`](./docs/personal/t3-watch.md)。

- 本地 file URL 链接（2026-12-17，功能分支第二轮）：只接受本地/localhost 的 file URL，解码一次并走会话授权预览；说明文字与文件 chip 右键菜单保留，未授权/远程链接降级纯文本。桌面 PDF/图片/Markdown/HTML 复用原预览，Web Remote HTML 明确降级为源码，详见 changelog 同日“第二轮”记录。

- 文件名候选链接与目录预览修正（2026-12-17，功能分支第三轮）：常见文件后缀仅作为候选，当前会话授权解析到本地存在文件才升级为 chip，否则保留原外链；粘贴与序列化不删除链接，TipTap paste rule 仅防覆盖已有 href。外链去尾随全角标点；目录文本/PDF/Office 预览返回 null，diff 保留空内容，FIFO/socket/设备文件继续非阻塞拒绝。桌面与 Web Remote 共用组件，详见 changelog 同日“第三轮”记录。

- 特殊文件防阻塞（2026-12-15，功能分支）：主进程读取工作区、会话与附加目录用户文件时，经 `personal-safe-file-read.ts` 非阻塞打开并校验打开后的普通文件类型；保留符号链接跟随。预览、diff、附件、文档、Skill/指令、Vault 与会话历史接入；特殊文件返回明确错误。renderer 的 `personal-diff-display.ts` 统一错误展示与空 diff 关闭判定（读取失败不关闭，恢复普通文件后恢复 diff）。fixture 桌面回归 `desktop:fifo`，详见 changelog 同日记录。

- 离线批量整理工作区：版本化计划 JSON、默认只读预览、退出应用后备份执行，迁移委派会话树/定时任务历史与飞书绑定；实现独立于上游 manager，操作与回滚见 [`workspace-reorg.md`](./docs/personal/workspace-reorg.md)。
- 桌面输入框会话用量指示器。
- 跨工作区记忆路由与搬移建议（默认关闭，2026-12-07 功能分支）：静态会话目录、按需只读 `workspace_memory`、已有/新项目的用户确认搬移横幅与持久化决定；排除 confined，手机按源/目标/委派子树授权。配置与安全边界见 [`workspace-routing.md`](./docs/personal/workspace-routing.md)。
- Skill 全局统一：`~/.proma/shared-skills/` 与 `shared-skills-inactive/` 同时存在时，所有工作区共用这两个目录（路径重定向，新建工作区不再复制模板）。逻辑在 `personal-shared-skills.ts`；涉及上游文件（均为 1–3 行级接入）：`apps/electron/src/main/lib/config-paths.ts`（两个 Skill 路径函数）、`agent-workspace-manager.ts`（`copyDefaultSkills` 早返回）、`workspace-watcher.ts`（启停共享目录监听）、`agent-prompt-builder.ts`（系统提示词 Skills 路径）、`packages/shared/src/utils/skill-usage.ts` 与 `renderer/components/agent/tool-phrase.ts`（识别 `shared-skills/<slug>/SKILL.md`）、`apps/electron/src/main/ipc.ts`（旧预览路径识别；另含 `file:resolve-path` 目录直接返回 null）。
- 配色（2026-12-20，功能分支）：设置 `themePalette` 与明暗模式正交，通用 JSON（oklch/hex/rgb，version 1）经 `scripts/personal/generate-theme-palettes.ts` 生成 CSS 变量与注册表；内置 NieR: Automata、Nord、Tokyo Night、Swiss Ink 四套配色，覆盖设置页选择、终端（桌面与手机）、聊天代码块（Shiki 主题随配色）；默认配色零变化，手机端只显示不可改（`settings:update` 仍 denied）。格式、映射表、对比度与新增方法见 [`theme-palettes.md`](./docs/personal/theme-palettes.md)。上游接入（均为 1–25 行）：`types/settings.ts`、`settings-service.ts`、`ipc.ts`、`preload/index.ts`、`renderer/main.tsx`、`renderer/index.html`、`AppearanceSettings.tsx`、`TerminalTabContent.tsx`、`packages/ui` 的 `CodeBlock.tsx`、`packages/core` 的 `shiki-service.ts`（一个主题名）。

个人版以完整跟随官方正式 tag 为默认（方案 A），保留数据格式兼容和回退开源版能力。主要差异：手机 Web Remote（loopback + Tailscale、IPC deny-by-default；代码高亮改用不依赖 WebAssembly 的引擎，CSP 不放宽）、桌面 iOS 模拟器面板、EgoBrowser 原生工具、协作子 Agent 完成后自动唤醒父会话（可在 `personal-settings.json` 关闭）、个人版数据导入/备份/打包/更新脚本、GPT-6.1 Sol Codex 模型支持、Agent 图片上下文预算（Read 缩图、请求前旧图移出）与请求级诊断日志，以及隐藏不使用的桥接、Copilot 新建入口和 Agent Island 初始化；保留旧数据兼容。详细实现和逐次改动见 [`docs/personal/changelog.md`](./docs/personal/changelog.md)，手机访问见 [`docs/personal/web-remote.md`](./docs/personal/web-remote.md)，子任务自动唤醒见 [`docs/personal/delegation-auto-wake.md`](./docs/personal/delegation-auto-wake.md)。

## 本分支实验（尚未合入）

- **Goal Memory M0：已回退、数据已删除、开发搁置（截至 2026-11-08）**。M0 曾于 2026-11-05 合入并随 `ea92ba72`/`4fefcd5f`/`b1f26910` 安装；真实会话中提示缓存命中率由约 98.8% 降到约 15%（动态恢复包插在缓存边界之前），用户决定回退并暂停 Goal 模式开发。回退版 `3a2da9d6` 于 2026-11-08 安装：相关代码（含 `/命令` 粘贴例外、`/goal` 气泡显示）恢复到 `1c373673`，与上游的差异不再包含 Goal 相关触点，缓存命中率恢复。2026-11-08 按用户要求删除 `~/.proma/goal-memory/` 与 6 个 goal 分支（本机与外置硬盘的更新前备份中的副本按 maintenance §4 保留）。历史设计与验证记录保留在 [`goal-memory.md`](./docs/personal/goal-memory.md)。
- MCP 工具 schema 兼容化（2026-11-05）：MCP 工具 `inputSchema` 顶层的 `oneOf`/`anyOf`/`allOf` 从发给模型的 schema 中移出并写入工具描述（Anthropic 拒绝此类 schema，会使整次请求 400），`required` 形状的约束在执行前由本地补回校验。逻辑在 `personal-mcp-schema.ts`；上游接入 `apps/electron/src/main/lib/adapters/pi-mcp-tools.ts`（schema 转换、描述追加、执行前校验，约 7 行）。
- 安装脚本启动环境（2026-11-08）：`scripts/personal/install-update.sh` 经新文件 `scripts/personal/launch-env.sh` 启动应用，清除调用者 shell 的 `PROMA_*` 变量、只沿用 launchd 的值，启动后 `ps eww` 自检。只涉及个人版脚本，不改应用代码。
- 外部受限工作区（2026-11-15）：工作区 `externalAccess` 新增 `'confined'`，供客户飞书群 Bot 使用：默认拒绝工具、读写仅限项目文件与本会话工作台、Bash 仅白名单入口、不加载 MCP/Skills、精简系统提示、飞书与通用 Bridge 命令锁定在本工作区、会话来源标记。顺带修复“对其他工作区只读”模式 Write 的 `~`/`@`/`file://` 路径绕过。SSOT 见 [`confined-workspace.md`](./docs/personal/confined-workspace.md)。逻辑在 `personal-confined-workspace.ts`、`personal-confined-paths.ts`；上游接入：`agent-orchestrator.ts`、`adapters/pi-agent-adapter.ts`、`workspace-readonly-policy.ts`、`agent-session-manager.ts`（`confinedOrigin`）、`agent-workspace-manager.ts`、`feishu-bridge.ts`、`bridge-command-handler.ts`、`agent-collaboration-tools.ts`、`ipc.ts`、`packages/shared/src/types/agent.ts`、`WorkspaceSelector.tsx`、`LeftSidebar.tsx`。
- 项目子目录指令跨请求恢复（2026-11-17）：修复同一会话首次访问含 AGENTS.md / legacy CLAUDE.md 的项目子目录后反复提示“下一轮重试”的循环（每个外层请求新建 `ProjectInstructionScopeController`，内存 pending 随之丢失）。已发现的子目录引用写入 Pi 会话 custom entry `proma-project-instruction-scopes-v1`（只含版本、owner 会话 ID、规范项目根与相对目录，不含规则正文或放行标记），按当前分支 `getBranch()` 恢复，每次 agent start 重新解析并注入可信系统提示后才放行；不同会话、项目根、分支互不继承。行为变化：规则解析失败、符号链接离开项目根、状态损坏或保存失败时改为阻断并给出原因（原先解析失败直接放行）。新增 `adapters/pi-project-instruction-state.ts`；上游接入：`adapters/pi-project-instruction-scope.ts`、`adapters/pi-agent-adapter.ts`（传入会话状态、provider 调用前就绪检查，4 行）、`project-instruction-resolver.ts`（导出 `MAX_TOTAL_BYTES`）。旧版本会忽略该 custom entry，回退安全。
- 定时任务复用会话迁移修正（2026-11-29）：上游 `ebfd3a58` 的 Pi-only 迁移以 `agentRuntime !== 'pi'` 判断旧任务，但该字段在首次迁移时已被删除，导致此后每次启动都清空所有任务的 `lastSessionId`，`reuse` 模式任务每次重启都新建会话。改为：有 `agentRuntime` 字段时按其值判断；无字段时只对迁移前索引版本 < 3（Pi-only 之前）的任务清空。上游接入：`apps/electron/src/main/lib/automation-manager.ts`（常量 + 两行条件）。
- 安装脚本暂停写数据目录的 LaunchAgent（2026-11-29）：`install-update.sh` 备份前检测已加载、引用数据目录的用户 LaunchAgent，默认拒绝（exit 5），`--pause-launch-agents` 时等待空闲后暂停、所有退出路径恢复；`--launch-agents-dir`/`--launchctl` 供 /tmp 演练注入。只涉及个人版脚本，不改应用代码，不需要打包。说明见 `maintenance.md` §4。
- 手机端查看并输入已有终端（2026-12-01）：Web Remote 可查看已授权会话中已打开的终端并输入（文本、密码模式、Enter/Ctrl+C 等快捷键），不能新建/关闭/resize；受限与只读工作区拒绝。终端归属取自主进程登记表；桌面终端 Tab 未挂载时主进程兜底确认输出；慢连接按终端定向重同步；已退出的手动终端保留最终回放直至回收。逻辑在 `personal-remote-terminal.ts`、`personal-terminal-output-ack.ts`、`personal-mobile-terminal-fixture.ts`（仅 fixture 开发实例）、`renderer/components/personal/PersonalRemoteTerminal.tsx`、`renderer/lib/personal-remote-terminal.ts`；上游接入：`main/index.ts`、`terminal-service.ts`（登记表查询、尺寸表、退出回放保留、ACK 兜底接入）、`web-remote-ipc.ts`、`SidePanel.tsx`、`RightSidePanel.tsx`、`packages/shared/src/types/terminal.ts`（snapshot 可选字段）。说明见 `web-remote.md` §4“终端”。
- 手机端选区引用（2026-12-04）：触屏上用 `selectionchange` 防抖捕获选区，浮窗放在选区下方并加大按钮，触摸点击时冻结候选，引用后不自动聚焦输入框；判定以实际 `pointerType` 为准，桌面鼠标不变。逻辑在 `renderer/lib/personal-touch-selection.ts`；上游接入：`AgentHistorySelectionLayer.tsx`、`SelectionActionPopover.tsx`、`rich-text-input.tsx`、`DiffTabContent.tsx`、`VaultView.tsx`、`LiveMarkdownEditor.tsx`（各 1–10 行）。
- 手机端输入框收起/展开（2026-12-08，功能分支）：手机视图下输入框可收起为 44px 紧凑栏（保留展开/聚焦、未发送圆点、排队数、运行中停止），草稿与 chip 不丢，引用/附件/重新编辑自动展开且不弹键盘，状态存本机 localStorage；桌面不变。逻辑在 `renderer/lib/personal-composer-collapse.ts`、`renderer/components/personal/PersonalComposerCollapse.tsx`；上游接入：`AgentView.tsx`（包裹输入框 + 排队条上移 + 若干 hook，约 +40/-12 行）、`rich-text-input.tsx`（插入入口展开、`focus()` 句柄，约 +15 行）、`AgentMessages.tsx`（注册贴底恢复桥，+3 行）；个人版手机补丁 `mobile-js.ts` 放行收起栏的触摸聚焦。说明见 `web-remote.md`“输入框收起/展开”。
- 委派检查点（2026-12-06）：主会话一轮内工具调用达阈值（默认 20）且有文件修改、尚未委派时，在当次工具结果末尾追加一次提醒，要求主 Agent 按 Skill `subagent-dispatch` 重新判断；不改系统提示与历史前缀。逻辑在 `personal-delegation-checkpoint.ts`；上游接入：`agent-orchestrator.ts`（+5）、`adapters/pi-agent-adapter.ts`（+10）、`adapters/pi-utility-adapter.ts`（日志事件白名单，+3）。说明见 `delegation-auto-wake.md`。

## 同步规则

- `main` 只用于跟随/对照官方；同步只选官方正式 tag。使用 `sync/YYYY-MM-DD` 分支完成合并、冲突处理、验证；功能开发用 `feature/*`。
- 当前采用完整跟随方案 A，同时尽量缩小上游文件改动面。同步官方新 tag 时，若官方 Electron 低于个人版当前版本，保留个人版版本（见“基线”中的例外）；若官方升了大版本，按跨大版本升级单独评估。若最新正式 tag 距今 ≥8 周，或冲突试探冲突文件 >30，周检建议切换为独立维护/选择性引入方案 B，由用户决定。
- 数据格式保持上游兼容；不迁移到商业版。变更记录只追加到 `docs/personal/changelog.md`，标题 `## YYYY-MM-DD: ...`；修订事实不得重写历史，追加更正记录。
- 共同维护分工、数据安全和安装权限以 [`docs/personal/maintenance.md`](./docs/personal/maintenance.md) 为准；操作步骤以 runbook 为准。每次同步按 `CLAUDE.md` §6 验证。

## 构建、安装与验证入口

- 安装依赖：`bun install`；类型检查：`bun run typecheck`；全量测试：`bun test`（必须 0 fail / 0 error）。
- 构建：在 `apps/electron` 执行 `bun run build:main`、`build:agent-runtime`、`build:terminal-runtime`、`build:preload`、`build:renderer`、`build:web-preload`、`build:cli` 和 native helpers；个人版打包入口 `bash scripts/personal/package-personal.sh`。
- 开发实例：`bash scripts/personal/mobile-preview.sh start`；模拟器预览：`sim`；手机回归：`test`；状态查看：`status`。安装包安装由 Claude Code 按 maintenance 交接流程执行，Proma 不运行 `install-update.sh`。
- 跨区搬移的 fixture-only 桌面/手机及真实重启回归：见 [`docs/personal/workspace-routing.md`](./docs/personal/workspace-routing.md#确认反馈与隔离回归)。
- 详细步骤和安全限制分别见 `CLAUDE.md` §6、`docs/personal/maintenance.md` 与相关 runbook。

## 已知问题与待办

- Renderer 首屏主 bundle 约 5.74 MB（Brotli 约 1.74 MB）；因未证明安全切分能减少首屏 ≥30%，暂不改构建配置，分析见 Web Remote 文档。
- `serve-sim@0.1.47` 已改为 apps/electron 精确运行时依赖，内置路径使用 Electron 自带 Node，npx 保留为包缺失时回退；待后续正式打包复核 ASAR 签名与安装版行为。
- 手机适配新增的 `data-web-remote-*` 稳定性标记当前保留；替换前需证明替代定位唯一且全套 iPhone/Android harness 通过。
- 待合入分支、后续待办、真实负载测试触发条件与 dev 数据约定的唯一清单：[`docs/personal/backlog.md`](./docs/personal/backlog.md)；逐次安装与验证结果见 changelog 末尾。

## 变更历史

完整历史（原文迁入）：[`docs/personal/changelog.md`](./docs/personal/changelog.md)。
