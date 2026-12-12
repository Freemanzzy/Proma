# 手机访问（Web Remote）使用说明

> 个人版功能。经 Tailscale 私有网络，用手机操作 Mac 上正在运行的 Proma。代码位于 `apps/electron/src/main/lib/web-remote/`；手机适配 CSS/JS 源文件分别位于 `full-ui/mobile-patch/mobile-css.ts` 与 `mobile-js.ts`，由主进程 esbuild 内联至 `renderWebRemoteMobilePatch()` 输出。变更记录见 [`PERSONAL.md`](../../PERSONAL.md)。

## 1. 它是什么

- 手机加载的是**与桌面同一套界面**（`/app/`），所有计算、文件、Skill、MCP、定时任务都在 Mac 上；手机只是远程窗口。
- 另有轻量页面 `/`（第一期），作为弱网或快速审批的备用入口。
- Mac 必须开机、接电源、不睡眠；合盖睡眠后手机无法连接。

## 2. 启用条件与数据位置

| 项目 | 说明 |
|---|---|
| 运行实例 | 个人版安装包（日常使用，数据 `~/.proma`）；或开发实例（数据 `~/.proma-dev`，用于预演）。官方打包版一律拒绝 |
| 启动开关 | 安装版：配置 `enabled: true`（完整界面另需 `fullUi: true`），无需环境变量。开发实例：环境变量 `PROMA_WEB_REMOTE=1` **且** 配置 `enabled: true` |
| 监听 | 只监听 `127.0.0.1:17888`，对外只经 Tailscale Serve（仅 tailnet 可达） |
| 数据目录 | 安装版 `~/.proma/web-remote/`，开发实例 `~/.proma-dev/web-remote/`：`config.json`、`devices.json`、`pairing.json`、`push-subscriptions.json`、`vapid.json`（均 0600，不入库） |
| 端口 | 安装版 `127.0.0.1:17888` ← Tailscale Serve https 443（常开）；开发实例 `127.0.0.1:17889` ← Tailscale Serve https 8443（仅同步验证期间临时开启，结束即关闭）。开发实例 `allowedOrigin` 带 `:8443` |

启动当前测试分支的开发实例（须遵守已批准的临时安全措施）：

```bash
PROMA_WEB_REMOTE=1 bash scripts/personal/dev.sh
```

开发实例默认使用 `~/.proma-dev`。需要隔离合成回归数据时，可在未打包开发实例启动前设置 `PROMA_DEV_DATA_DIR_NAME=.proma-dev-fixture`；仅允许匹配 `^\.proma-dev-[a-z0-9-]+$` 的目录名。Web Remote 与其管理脚本只对未打包开发实例中的 `.proma-dev` 或符合该命名规则的隔离目录开放，并仍要求 `PROMA_WEB_REMOTE=1`；非法值会警告并回退默认目录。打包版始终使用 `~/.proma`，忽略该变量，非个人版打包应用仍拒绝 Web Remote。

开发启动器通过 Perl `POSIX::setsid()` 创建独立进程组，再启动 `dev.sh`；PID 文件记录启动器 PID、启动时间和隔离进程组 PGID（它们可能不同）。`status`/`stop` 会对照启动时间；身份不匹配时不信任原 PID，而按记录 PGID 逐 PID 核验命令行后处理。健康的 `stop` 只对隔离组内经白名单确认的仓库开发进程逐 PID 发送信号，不按进程组整体发信号；旧格式 PID 文件仅列出候选并改名保留。进程仍在但 17889 未监听时报告“不健康”、只关闭开发用 8443 Serve，不结束进程。`apps/electron/scripts/dev-kill.ts` 仅报告疑似 Electron dev 进程 PID，从不发送信号。开发预览测试不得退出或结束正式版。

暴露给 tailnet（安装版，只需一次，可随时撤销）：

```bash
tailscale serve --bg --https=443 http://127.0.0.1:17888
tailscale serve --https=443 off   # 撤销
```

开发实例（同步验证时临时开启，结束后关闭）：

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:17889
tailscale serve --https=8443 off
```

## 3. 配置（`config.json`）

| 字段 | 含义 |
|---|---|
| `enabled` | 是否启用服务（需重启实例） |
| `fullUi` | 是否启用完整桌面界面 `/app/`（需重启实例） |
| `allowedOrigin` | 手机访问的 HTTPS 地址（Tailscale 主机名），写操作与 WS 校验 Origin |
| `allowedTailscaleLogins` | 允许的 Tailscale 账号 |
| `trustedTailscaleNodes` | 免配对的受信设备名（Tailscale 设备名，换 VPN 客户端后名字会变） |
| `workspaceScope` | `all`（全部工作区）或 `allowlist` |
| `allowedWorkspaceIds` | `allowlist` 模式下开放的工作区 |

推荐通过桌面 **设置 → 远程连接 → 手机访问** 管理：服务状态、访问地址、受信设备（从 tailnet 在线设备中添加/删除）、已配对设备（撤销、生成配对码）、工作区范围、通知订阅与测试通知。该分区只能在桌面使用，手机端不可见也不可调用。

命令行备用：`scripts/personal/web-remote.sh pair | devices | revoke <deviceId>`。

## 4. 手机端

1. 手机登录与 Mac 相同的 Tailscale 账号并保持连接（iOS 上 Shadowrocket 内置 Tailscale 在后台容易掉线，官方 Tailscale App 更稳定）。
2. 打开 `https://<Mac 的 Tailscale 主机名>/app/`：受信设备直接进入；其他设备输入桌面生成的 6 位配对码。
3. 添加到主屏幕：iPhone Safari“分享 → 添加到主屏幕”；Android Chrome“菜单 → 添加到主屏幕”。从图标打开为全屏应用。
4. 开启通知：从主屏幕图标打开后，点顶栏“开启通知”并允许（iPhone 只支持主屏幕模式）。

手机端可用：会话与实时输出、Skill（`/`）、`@` 引用、模型与权限模式切换、新建会话、附件（相册/拍照/文件/粘贴，单文件 25 MB）、提问与计划审批、中止、Todo、定时任务、MCP/Skills、文件面板与预览。顶栏“刷新”会重新加载 `/app/` 并重建 WebSocket；右侧工作区使用顶栏标题下拉切换已打开页面，项目记忆与详情表单按“列表 → 详情 → 返回”显示；侧栏单击切换会话，左右面板带手机端过渡与触控反馈。手机端不可用：设置页、新建/关闭终端、原生对话框、在 Finder 打开、解密密钥、快速任务浮窗等桌面专属能力。

Web Remote full-ui 的 `agent:stream:complete` 只向手机镜像完成状态和元数据，不携带已持久化的 `messages` 列表；renderer 仍通过既有 `agentMessageRefreshAtom` 刷新并调用 `agent:get-sdk-messages` 获取持久化历史。桌面 Electron 收到的完成事件不变。

代码块语法高亮：`/app/` 页面的 CSP（`web-remote-server.ts`）不允许编译 WebAssembly，Shiki 默认的 Oniguruma 引擎在手机端无法初始化。`packages/core/src/highlight/shiki-service.ts` 在 `window.__PROMA_WEB_REMOTE__ === true` 时按需加载 JavaScript 正则引擎（`forgiving: true`，跳过少数无法转换的正则），CSP 不变；桌面仍用默认引擎。

Android 等触屏设备切换会话时，程序触发的输入框 autofocus 不会弹出软键盘；用户直接触摸输入框仍按浏览器默认行为聚焦并弹出键盘。

### 历史图片与长工具结果

历史窗口内，解码后不超过 256 KB 的图片可直接在手机以 `<img>` 显示；每次返回（首屏或“加载更早”页）从最新内容向前累计，内联图片总量不超过 1 MB。其他图片以卡片显示大小并可点按加载；超 2 MB 的 tool_result 文本会先显示截断预览，点按后在原位读取并展开完整文本。单张按需图片读取上限 25 MB，原文展开上限 2 MB；超过上限或会话/消息发生变化时提示刷新或在桌面查看。

顶部的“省流量模式”开关可手动启用/关闭并记入 localStorage。未手动选择时，浏览器报告 `slow-2g`/`2g` 或 downlink < 1 Mbps 会自动开启。开启后历史尾部预算为 256 KiB，内联图片预算为 0（全部点按加载）；关闭时首屏/常规历史预算为 1 MiB、内联图片预算为 1 MiB。此预算由 Web Remote shim 仅附加到手机的历史 IPC 参数，不改变桌面行为；显式“加载更早”仍按 2 MiB/页。

对话 Markdown 中经 `file:resolve-path` 解析的本地 PNG/JPG/JPEG/GIF/WebP/BMP 图片，Web Remote 使用同一路径授权的 `file:read-binary-base64` 返回 data URL，单张直接读取上限 8 MiB，并按路径在当前页面缓存。更大的图片显示“图片较大（>8 MB），点按加载原图”；用户点按后以 50 MiB 上限读取、按路径缓存并替换为原图，读取中显示“正在加载…”，失败显示“图片无法读取，点按重试”。SVG、PDF 等其他文件仍使用原有解析结果。桌面行为不变。


媒体标记仅由 Web Remote 的历史裁剪层生成，包含会话 ID、SDK 消息 UUID（缺少 UUID 时使用消息索引）及整条消息 SHA-256、块路径与内容校验摘要。按需读取通过 `web-remote:get-history-media` 只读 IPC，并按会话所属工作区授权；定位不唯一、摘要变化、越权或目标不存在均拒绝。桌面 renderer 的 SDK 历史返回不经该移动端裁剪，不包含 Web Remote 标记。

### 选区引用（2026-12-04 起）

在手机上长按选中 Agent 历史、文件预览或 Vault 笔记里的文字，选区稳定约 0.3 秒后，在选区**下方**出现“为 Agent 引用”（Agent 回复上另有“探索此分支”），避开系统的拷贝菜单；拖动选择手柄时浮窗跟随，选区取消后隐藏。点按后引用 chip 出现在输入框，不自动聚焦、不弹键盘。2000 字符上限、流式尾部不可引用等规则与桌面相同。判定以实际 `pointerType` 为准，桌面鼠标行为不变。逻辑在 `renderer/lib/personal-touch-selection.ts`。回归：`mobile-preview.sh test iphone:quote android:quote desktop:quote`（不调用模型，只断言 chip 与待发送内容）。

### 输入框收起/展开（2026-12-08 起）

手机视图（Web Remote 且宽度 ≤767px，与 `isMobileWebRemote` 同一判断；桌面和大视口不变）里，输入框可以收起成一条紧凑栏，让出屏幕给消息。

- **展开态**：输入框上方边缘有一个向下箭头小按钮（“收起输入框”，触控区 44×44），点按收起。
- **收起态**：底部只剩约 44px 的一条栏：左侧“展开”箭头（只展开，不弹键盘）、中间“输入消息…”（展开并聚焦，弹键盘）、有草稿/引用 chip/附件时的小圆点（“有未发送内容”）、排队消息数、运行中时的停止按钮（≥44×44）。
- **自动展开（不聚焦、不弹键盘）**：选区“为 Agent 引用”插入 chip、文件/会话引用插入、重新编辑/撤回到输入框、附件数量或引用增加。手机视图下文件/会话引用插入也不再聚焦编辑器。
- **横幅**：权限、提问、计划审批、工作区搬移建议本来就在输入框之外，收起时仍显示可点；提问/计划审批横幅出现时本来就替代整个输入区。排队消息条原本在输入框内部，收起时移到收起栏上方（最高 34vh，可滚动），发送/撤回/删除仍可点。
- **只是隐藏**：编辑器不卸载，草稿、chip、附件、模型/权限选择保持；收起时先 blur 并对隐藏区域设 `inert`/`aria-hidden`。
- **状态**：每台设备一个全局开关，存在本机 `localStorage`（键 `proma-personal-composer-collapsed`，值 `1` 为收起），不调用 `settings:update`；刷新、重连保持，缺失或损坏按展开。同一设备多个标签页通过 `storage` 事件同步；所有订阅者卸载期间（切到 Vault/规划页）错过的修改，在重新订阅时补读。
- **消息区**：高度随之变化；原本在底部则整个过渡期内保持贴底。`use-stick-to-bottom` 只观察内容高度，且容器变高时浏览器夹取 `scrollTop` 会被它当成“用户上滑”而解除锁定；内容恰好容得下时无法靠向下滚动恢复，所以过渡结束后经 `AgentMessages` 注册的桥（`usePersonalStickBridge`）调用库的 `scrollToBottom` 并清除 `escapedFromLock`，之后增长的内容继续跟随。动画 150ms，`prefers-reduced-motion` 下无动画。
- **键盘**：页面的触屏焦点守卫会 blur 非用户触摸触发的编辑器聚焦；“输入消息…”的触摸被守卫放行（`mobile-js.ts` 的 `data-personal-composer-open`），其他程序聚焦仍被拦截。
- **已知限制**：宽度跨过 767px（如 iPad 分屏、折叠屏展开）时输入框会重新挂载一次，草稿因保存在状态中不丢；排队消息条在 harness 中用页面内桩替换队列快照模拟，不向主进程真实排队；其“发送/撤回/删除”只做命中测试，未点击。
- 实现：`renderer/lib/personal-composer-collapse.ts`（状态与判定）、`renderer/components/personal/PersonalComposerCollapse.tsx`（视图）；上游接入：`AgentView.tsx`（包裹输入框 + 三行 hook）、`rich-text-input.tsx`（插入入口展开、`focus()` 句柄）。回归：`mobile-preview.sh test iphone:composer-collapse android:composer-collapse desktop:composer-collapse`（fixture 默认包含；不调用模型，运行状态由页面内伪造事件与 `stopAgent` 桩模拟，横幅用 fixture 内临时路由设置，结束时清理；fixture 里 `Fixture A / 置顶会话` 被其他套件追加过真实对话时 `quote` 套件会找不到 fixture 文本，须用 `mobile-preview.sh fixture` 重建）。

### 终端（2026-12-01 起）

手机端可以**查看并输入已授权会话里已经打开的终端**（Agent 用可见终端打开的、桌面手动打开的都可以），用于在手机上回应 `sudo` 密码、`y/n` 确认或输入短命令。不能新建、关闭、kill 终端，也不能改终端尺寸。

- 入口：会话右侧工作区的终端 Tab（手机端为只读 xterm）。输入区有“文本/密码”切换和发送按钮，以及 Enter、Ctrl+C、↑、↓、Tab、Esc 快捷键。**先确认终端已显示密码提示再输入**；密码模式只遮罩手机上的输入框，不改变 shell 的回显设置。
- 密码模式：输入框 `type=password`，关闭自动填充/纠错；发送时附带回车，发送前就清空；不写入页面状态、本地存储、日志、计量或错误信息。失败不会自动重发。main.log 只记一行审计：`sessionId` 前 8 位、`terminalId` 前 8 位、字节数、模式（text/password/key），不含内容。
- 授权：终端所属会话只取自主进程登记表，不信任请求里的 sessionId；会话必须在远程允许范围内，所属工作区为“外部受限”或“对其他工作区只读”时，列表、快照、输入、事件一律拒绝。授权变化时实时生效。
- 输出：桌面终端 Tab 未打开时，主进程在 250 ms 内代为确认输出（`personal-terminal-output-ack.ts`），手机仍能看到后续输出与密码提示；桌面挂载时保留原有背压。手机网络慢时，超过高水位的终端输出暂停排队，恢复后发 `web-remote:terminal-resync`（只含 terminalId），手机用快照 + 序号补齐，不重复、不缺口；回放缓冲为每终端最近 1,000,000 字符。已退出的终端保留最终输出直到桌面关闭 Tab 或会话回收，手机端退出后不可再输入。
- 尺寸以桌面为准，手机每 3 秒随终端列表同步，只改本地显示。
- 通道：`terminal:input`、`terminal:snapshot`、`web-remote:list-session-terminals` 与 `terminal:output/exit/agent-open/agent-close`、`web-remote:terminal-resync` 为 session 级；`terminal:create/kill/resize/ack-output`、`agent:open-terminal`、`agent:open-folder-in-terminal` 仍拒绝。
- 回归：`mobile-preview.sh test iphone:terminal android:terminal`（fixture 默认测试已包含 `iphone:terminal`），用合成 `read -s` 脚本与哨兵密码，验证遮罩、清空、DOM 与日志无明文、Ctrl+C、桌面 Tab 卸载时仍可输入、断网补齐、慢连接重同步、退出锁定、尺寸同步、受限/只读工作区拒绝。

## 5. 通知（Web Push）

- 推送时机：运行完成、运行失败、工具审批、Agent 提问、计划审批、定时任务完成/失败。
- 静默：该会话正在某台手机前台打开时，不向这台手机推送；同一会话同类事件 30 秒内去重。Web Remote 页面检测到 Service Worker 已有推送订阅时，不再创建页面内 `Notification`，提示音行为不变；没有推送订阅时保留页面通知回退。服务端每次推送结果记录 `[INFO] scope=Web Remote 推送`，仅含设备哈希、事件 kind 和状态，不含通知标题或正文。
- 推送经 Google（Android）/ Apple（iPhone）推送服务，Mac 通过代理 `http://127.0.0.1:7897` 发送；推送服务返回 404/410 时自动删除失效订阅。

## 6. 安全边界

- 网络：只监听回环地址；只经 Tailscale Serve（不使用 Funnel）；Serve 注入 `Tailscale-User-Login` 并剥离客户端伪造的同名头。
- 身份：配对设备用 32 字节随机令牌（服务端只存 SHA-256，Cookie `HttpOnly; Secure; SameSite=Strict`，可撤销）；连续超过 30 天未使用时按 `lastUsedAt`（无则 `createdAt`）惰性撤销，撤销超过 30 天的记录自动清理；受信 `tailnet:*` 身份不受期限影响。受信设备须同时满足：账号在允许列表、来源 IP 属于 tailnet、`tailscale whois` 返回同一账号且设备名在受信列表。本机其他进程理论上可伪造回环请求头，但本机进程本就拥有同等权限。
- IPC 分级：`full-ui/channel-policy.ts` 为全部 IPC 通道的显式分级表，**未分级即拒绝**，启动时校验覆盖率（当前 100%）。`agent:get-personal-session-usage` 为只读 session 级通道，仅返回授权会话的 token/cache 汇总，调用参数中的 sessionId 必须解析并校验在允许范围内；聚合子会话时还会逐个检查其所属工作区是否允许，跨到未授权工作区的子会话不会计入。桌面调用不受此过滤影响。级别：`read`、`session`、`workspace`、`write`、`confirm`（手机端二次确认，如删除会话/Todo、定时任务立即运行）、`denied`（凭据、终端、设置写入、原生窗口等）。历史媒体读取使用 `web-remote:get-history-media`，为 session 范围只读；请求须解析到已授权会话，并在读取前校验 UUID/索引、消息 SHA-256 与块路径。
- 过滤：列表类返回与流事件按会话所属工作区过滤；文件类通道对目标路径做 realpath 范围校验；设置、渠道、MCP 配置返回前掩码密钥字段。

## 7. 维护与排错

| 现象 | 原因与处理 |
|---|---|
| 手机页面空白 | web preload 缺失或过期；开发模式会自动重建，否则运行 `bun run --cwd apps/electron build:web-preload` |
| 手机提示需要配对 | 手机当前 Tailscale 设备名不在受信列表（常见于切换 VPN 客户端）；在桌面“手机访问”中添加 |
| 页面打不开 | 手机 Tailscale 掉线（在 Mac 上 `tailscale status` 查看）；或开发实例未运行（`lsof -iTCP:17888`） |
| 某个功能在手机上点了没反应 | 可能是上游新增 IPC 通道未分级；查看开发实例日志中的“未分级通道”，在 `channel-policy.ts` 中分级 |
| 通知收不到 | 确认从主屏幕图标打开并已允许通知；桌面“手机访问”中发送测试通知；检查代理 7897 |

手机预览与回归统一使用仓库脚本 `scripts/personal/mobile-preview.sh`（仅对开发实例运行，不对安装版运行）：

- `bash scripts/personal/mobile-preview.sh start`：检查 17889/5173 空闲、开启临时 8443 Tailscale Serve、以独立进程组启动开发实例并等待启动与分级覆盖率 100% 日志；PID 文件记录启动器 PID `DEV_PID`、隔离进程组 `DEV_PGID`、`PID_STARTED_AT` 与日志路径，日志位于 `/tmp/proma-mobile-preview.log`。
- `bash scripts/personal/mobile-preview.sh sim [--device <name|udid>]`：默认启动 iPhone 17 Pro 模拟器、打开 Simulator、生成配对码并通过 AXe 的辅助功能树定位配对控件，配对后打开 `/app/` 并以 `simctl` 截图确认界面。
- `bash scripts/personal/mobile-preview.sh fixture`：功能回归默认入口。每次将现有 `~/.proma-dev-fixture` 改名保留为 `.prev-*`、重建合成 fixture，以 `PROMA_DEV_DATA_DIR_NAME=.proma-dev-fixture` 启动后依次跑 `iphone:smoke`、`iphone:layout`、`iphone:session-sync`、`iphone:interactions`，最后按 PID 身份核验停止开发实例。fixture 仅含 2 个工作区、20 条合成会话与 2 个停用 Automation；渠道只复用一条已加密的 clipproxyapi API Key，不解密、不打印。完成后 fixture 留存供体验；`~/.proma-dev` 只读、不作功能回归数据。
- `bash scripts/personal/mobile-preview.sh test [suites...]`：默认运行既有 iPhone/Android 回归套件并追加 `iphone:heavy-session` 大会话套件；真实会话历史、空闲同步与实时同步 suite 默认使用下行 **3 Mbps**、上行 **1 Mbps**、延迟 **50 ms**。可在调用前设置 `PROMA_WEB_REMOTE_DOWNLOAD_MBPS`、`PROMA_WEB_REMOTE_UPLOAD_MBPS`、`PROMA_WEB_REMOTE_LATENCY_MS` 覆盖，或直接运行 harness 并传 `--download-mbps`、`--upload-mbps`、`--latency-ms`。0.5 Mbps 仍可显式用于压力测试（例如 `PROMA_WEB_REMOTE_DOWNLOAD_MBPS=0.5`），不是当前默认；显式 `iphone:cellular` 也遵循选定 profile。静态资源在开启节流前已加载，因此不代表更新后资源冷启动。每套单独去掉代理变量并受 420 秒外层 watchdog 保护，终端只汇总结果，完整 harness 输出分别保存在 `/tmp/proma-mobile-preview-<ua>-<suite>.log`；结束核查无残留 `proma-mobile-chrome`。\n- `bash scripts/personal/mobile-preview.sh status` 查看服务、模拟器与 harness 进程；`stop` 按记录的独立 PGID 枚举候选，逐 PID 核对 PGID、启动身份与仓库命令白名单后结束进程，再关闭 8443 并确认 Serve 路由状态，不发送进程组信号。用户需要继续体验时，最后运行 `start` 与 `sim`，保持服务运行，不要执行 `stop`。

### 主进程后台服务诊断

个人版主进程在 `main.log` 中以 `[INFO] scope=服务诊断` 记录 Web Remote 启停端口与原因、调度器启动和每 10 分钟一次心跳、Renderer/child process 退出原因与退出码，以及 `before-quit`/`will-quit` 阶段耗时。心跳字段包含最近 tick 时间、启用任务数和最近的 `nextRunAt`，不会记录任务提示词或会话内容。

主进程启动 2 分钟后开始每 5 分钟自检：Web Remote 配置启用但监听器未启动时记录 `[WARN]` 并尝试自愈，同一故障每 30 分钟最多尝试一次；最近 tick 超过 2 分钟时记录 `[WARN]` 并重置 tick 定时器；启用任务 `nextRunAt` 逾期超过 10 分钟时记录任务 ID 与逾期分钟数。自检不补跑自动化任务，也不改写 `nextRunAt`。

诊断示例（时间与数值为示意）：

```text
2026-10-07T09:00:00.000Z [INFO] main-process info name=Info scope=服务诊断 message=event=scheduler-heartbeat lastTickAt=2026-10-07T09:00:00.000Z enabledTasks=17 nextRunAt=2026-10-07T09:10:00.000Z
2026-10-07T09:05:00.000Z [WARN] main-process warning name=Warning scope=服务诊断 message=[服务诊断] event=automation-overdue id=auto-example overdueMinutes=11 action=observe-only
```

排查时在 `~/Library/Logs/@proma/electron/main.log` 搜索 `scope=服务诊断` 或 `event=automation-overdue`、`event=scheduler-tick-stale`；同一行的 `event` 标识具体阶段。

### 首屏资源拆分评估（2026-09-28）

使用 `build:renderer` 生成的当前产物按 chunk 大小排序（gzip 为构建日志数据）：

| 产物 | 原始体积 | gzip | 判断 |
|---|---:|---:|---|
| `index-DExTehsL.js` | 5,738,122 B | 1,738,120 B | HTML 唯一 module entry，首屏必需；内含代码编辑器/语法高亮等共享 UI，非独立桌面功能，不能直接排除 |
| `index-DplxyxBx.js` | 1,614,360 B | 492,360 B | 生成的独立 chunk，需调用时加载；现有构建输出未提供 module-level attribution |
| `emacs-lisp-*.js` | 779,850 B | 196,030 B | 语法语言 chunk，非桌面专用，通常按编辑内容按需加载 |
| `cynefin-*.js` | 691,030 B | 155,100 B | 图表/可视化 chunk，非桌面专用，交互场景使用 |
| `cpp-*.js` | 626,080 B | 44,820 B | 语法语言 chunk，按需加载 |
| `wasm-*.js` | 622,340 B | 230,290 B | 独立 WASM 相关 chunk，生成物未直接识别具体模块；不是桌面专用 |
| `mermaid.core-*.js` | 592,260 B | 138,360 B | Mermaid 图表核心，非桌面专用，图表场景使用 |
| `cytoscape.esm-*.js` | 443,720 B | 142,360 B | 图可视化依赖，非桌面专用，视图使用时加载 |
| `wolfram-*.js` | 262,390 B | 77,140 B | 语法语言 chunk，按需加载 |
| `vue-vine-*.js` | 190,050 B | 17,980 B | 语法语言 chunk，按需加载 |

当前 chunk 表可判断加载边界，但不能替代 Rollup 模块级可视化；首屏 entry 显示含有编辑器/高亮相关实现，尚未证明其中哪些依赖可延迟加载。1,511,206 B 图片为 `onboarding/hopper-seaside-white-house.png`，由 App 与 onboarding 组件引用；通常会在欢迎/新手引导 UI 中显示，不是已有会话的必要首屏画面，但图片 URL 是静态资源，若组件/浏览器提前请求仍需网络面板确认。

**不实施拆分**：目前没有可复现的安全代码切分方案与首屏提速 ≥30% 的证据；且主 entry 使用范围涉及桌面与手机共享界面，任何改动都需证明桌面行为不变。为遵守阈值，不改 Vite 或上游文件。后续建议先用 Rollup visualizer/sourcemap 确认 entry 内最大模块，再做临时分支验证手机 transfer/ready timing 和桌面回归。

### 上游改动面（2026-09-28）

- 基线 `v0.19.58..personal` 共 71 个上游已有文件发生修改（非新增）。分类：其他个人版/同步改动 59；桌面模拟器入口与挂载 4（`agent-atoms.ts`、`SidePanel.tsx`、`DiffPanelTabBar.tsx` 等）；浏览器移除及资源清理 8（内置浏览器 Skill 删除、主题预览资源清理等）。本轮未删除既有上游文件改动，因此改前/改后均为 71。
- `data-web-remote-*` 标记目前出现在 13 个 renderer 源文件中，形成 22 种标记名。包括 AppShell 的主内容/左右面板定位，详情与双栏布局标记，记忆/自动化/技能/MCP/文件视图的移动端布局标记，以及模拟器入口标记。主布局节点没有上游稳定的语义标记可唯一定位；详情与移动端专用控件也没有稳定且唯一的 aria-label/role/data 属性。仅靠 class 或文本会受样式重构、本地化影响或误选多个同类节点，故本轮保留这些标记，不做脆弱替换。
- 可复用的既有稳定特征仍优先使用：右侧 Tab 以 `role="tablist"` + `aria-label="右侧工作区"` 定位；设置按钮按既有 `aria-label` 定位。模拟器菜单/标签本身继续保留显式标记，以避免与其它同类菜单项混淆。

harness 默认整体超时 300 秒（可用 `--timeout-ms` 覆盖），每次页面评估前以 3 秒 CDP 探活；每次运行后自动撤销测试配对设备、删除自建会话、关闭 Chrome 并移除临时 profile。`full-ui/mobile-patch.test.ts` 使用 linkedom 执行注入脚本并多次触发 MutationObserver，验证刷新/面板/菜单/通知图标、标题和 Tab 下拉菜单的 DOM 写入趋于稳定。`layout` 检查文件、改动、Todo、定时任务、MCP/Skills 与项目记忆列表/详情的横向溢出和元素可点性；`panel-probe` 检查页面下拉中的 Tab 可点性；`mobile-polish` 检查刷新和会话单击切换。左侧项目名是展开/折叠分组，不是 `agentWorkspaceId` 切换，勿以此字段判定工作区按钮点击。同步上游后必须运行；安装后另由用户在安装版上用两台手机验收（CLAUDE.md §6 第 7 项）。每周一的版本检查任务会报告上游新增、尚未分级的 IPC 通道。

### Web Remote 计量与开发汇总

开发实例中可由已认证设备读取 `GET /api/dev/metrics` JSON；生产环境不提供该端点。IPC 快照按唯一 `connectionId` 键控，每项仍保留认证 `deviceId`，同设备并发连接不再覆盖彼此；快照只包含当前连接，断开时先写日志再移除。每条 `/api/ipc` 连接建立时立即记录一行 v2 `event:open`，包含 connectionId、设备哈希、`src` 与随机 page ID（不含会话 ID/标题）。full-ui shim 的 `src=shim` 与 `page` URL 参数仅用于区分同设备不同页面/连接。计量主日志按设备伪名、连接 ID、短时间窗 ID 与通道拆成多条 `[INFO] scope=Web Remote 计量` JSON 行，不含响应正文、会话标题或消息内容。字段严格区分：`responseUtf8` 是序列化响应 UTF-8 字节；`appFraming` 与 `base64` 分别是分片 JSON 帧开销和 Base64 payload；`appSent` 是两者合计（或未分片响应字节）；`estimatedDeflateRaw` 是对完整响应单独计算的压缩估算；`wireBytes: null` 明确表示 `ws` API 无法读取 permessage-deflate 后的真实线缆字节，不能把估算称作实测。另记录 calls、累计处理毫秒、分片数与窗口内 `bufferedAmount` 峰值。每 30 秒还汇总事件通道发送字节 Top 2、背压丢弃事件数、resync 次数及 `agent:stream:complete` 事件数 `scN`；摘要行以 `connectionId, bufferedAmountPeak, backpressureDroppedEvents, resyncCount` 开头，事件 Top 2 以 `[alias, bytes]` 紧凑元组放在末尾，目标总行长不超过 300 字符。没有事件内容，只保留通道短名/原名与字节/计数。已登记别名：`agent:stream:event`→`se`、`agent:stream:complete`→`sc`、`agent:session-metadata-changed`→`smc`、`agent:stream:error`→`sx`、`chat:stream:chunk`→`cc`、`chat:stream:complete`→`ccmp`、`chat:stream:error`→`cx`；其他通道保留原名。静态资源计量记录相对路径、原始文件字节、HTTP 实际 Content-Length、估算压缩字节与耗时；hash 文件使用 `Cache-Control: public, max-age=31536000, immutable` 与 ETag，非 hash 文件使用 `no-cache` 并支持 304；静态字节计量中的 304 发送字节为 0。开发端点只保存在运行时内存，不落入用户数据目录。

#### 会话列表同步与按需字段

- 完整 UI 目前必须保留全量列表，以支持全部工作区/归档视图、搜索与当前会话定位；不能只下发最近 30 条或截断列表。Web Remote 对 `agent:list-sessions`、`agent:list-active-sessions`、`agent:list-archived-sessions` 均应用移动端 metadata 瘦身，桌面 IPC 不变。
- 手机列表不再下发 `delegationGoal`、`piSessionFile` 或可能很大的 `piEntryBindings`。`piEntryBindings` 只在用户从一条回复启动“回复探索”时，通过 `web-remote:get-session-entry-bindings` 按目标 session 查询键→true 的最小映射；该接口为 `read/session`，请求须通过既有 session→workspace 授权校验。正式设备行为与跨工作区拒绝仍须按变更记录完成开发实例验收。
- 手机 renderer 对相同参数的 `agent:list-sessions`、`agent:list-active-sessions`、`agent:list-archived-sessions` 和 `agent:count-archived-sessions` 并发请求合并，并在 **3 秒**内复用成功结果；收到 `agent:session-metadata-changed` 后先失效这些列表缓存，再分发事件，避免复用过期快照。
- Push presence 每 5 秒仍需续报。会话 ID 优先使用当前历史窗口 `sessionId`、路由 ID 或活跃 Agent 行 ID；deep-link 需要标题时按 ID 查询 active 列表，其他缺 ID 情形按标题回退 active 列表，不调用全量 `agent:list-sessions`。解析结果按当前 session ID + 标题缓存，标题/ID 改变才重新解析；普通 heartbeat 只 POST presence。
- Web Remote 运行期间收到本地未知的 Agent stream/title session ID 时，只拉 `agent:list-active-sessions` 并以 `includeArchived=false` 合并；同 ID 60 秒内最多拉取一次，若 active 结果仍不含该 ID，则标为当前 renderer 生命周期内不可见、不再重复查询。桌面 renderer 继续保留全量快照路径。
- 以上瘦身不改变完整 session 搜索/加载范围。按需 Pi 节点接口的数据体积取决于单个会话分叉数，尚未给它设置分页上限；若单 session 数据异常大，需用真实使用数据另行评估。

### WebSocket 压缩（2026-09-29）

`/app/` full-ui 每个页面由 `web-electron-shim.ts` 独占一条 `/api/ipc` WebSocket；并发 IPC 调用共享当前 OPEN socket 或尚未完成的 `socketPromise`。自动重连退避定时器不会清空其他调用者已创建的在途连接；轻量配对页 `/` 的 `/api/stream` 是不同页面的独立通道。Web Remote WebSocket 为超过 16 KB 的消息启用 per-message deflate；服务端与客户端均禁用 context takeover，zlib 并发限制为 2，避免跨消息压缩状态与过量并发占用。iPhone UA 与 Android UA 的 Chromium harness 对 `/api/ipc` 均收到 HTTP 101，并协商 `permessage-deflate; server_no_context_takeover; client_no_context_takeover`。独立线缆侧探针确认 118,784 B 高重复文本帧在线路上压缩为 335 B，RSV1=true。此结果验证协议与压缩帧；不等同于 iOS Safari 真机验收。CDP 的 `Network.webSocketFrameReceived.payloadData` 是解压后的消息内容，当前 `Network.dataReceived` 未提供 WebSocket 线缆字节，因此不能据 CDP payload 计算实际压缩传输量。

### 大会话历史（2026-09-29）

- 手机通过完整 UI IPC 读取 SDK 历史时，服务端先将 tool_result 文本裁剪至约 16 KB（追加原长度提示），把 base64 图片块替换为含 MIME/尺寸估算的占位；原文提示“完整内容请在桌面查看”。首屏/常规读取默认按 1 MiB 序列化字节预算从尾部取完整轮次；省流量模式为 256 KiB；未裁剪历史会以 `hasEarlier/startIndex/omittedCount` 元数据标记。tool_use 与其 tool_result 被识别为同一轮，单个超预算轮次不拆分。
- 手机通过固定的“加载更早（已省略 N 条）”按钮以 2 MiB 页预算回取并前置到当前列表。此实现复用现有 `agent:get-sdk-messages` session-scope IPC，无新增通道或额外分级；桌面 IPC 返回值不变。React 侧只增加一行事件钩子，手机 DOM 入口由个人版 mobile-patch 添加。
- 大于 256 KB 的 IPC WebSocket 响应使用约 180 KiB UTF-8 分片并 base64 编码，携带请求 ID、序号和总数；客户端按序重组，任何进度分片都重置 35 秒无进展计时。小响应、ping/pong、断线恢复和 `agent:send-message` 失败提示沿用原路径。
- 全量大结果单条展开未实现：当前 SDK 历史 IPC 仅提供整段会话读取，不暴露有稳定消息 ID 的单条 tool_result 读取入口；故占位明确要求桌面查看，不在客户端保留或再次传输大原文。
- 端到端弱网验收：在 `~/.proma-dev` 创建 33,408,055 B 全合成 JSONL，会话覆盖 user/assistant/tool_use/tool_result 与 base64 图片。iPhone UA、300 ms 延迟、下行 3 Mbps、上行 1 Mbps 下，当前实现 7,911 ms 首次显示历史；点按“加载更早”后 DOM 消息数 242→484；工具结果截断副本与图片占位副本均确认，0 JS exceptions。临时 session 与 JSONL 已清理。CDP 观测到 2,831,569 B 解压后的 WebSocket payload、最大解压帧 245,870 B；这些是 payload 统计，不是线缆字节。
- 修复前对照使用开发版专用 `PROMA_WEB_REMOTE_HEAVY_SESSION_BASELINE=1`（仅 `NODE_ENV !== 'production'` 生效），关闭历史窗口/瘦身及分片传输，保留 WebSocket 压缩。相同 33 MB 测试在 40,420 ms 内仍未显示历史，随后 Web Remote IPC 连接断开；对照记录到 117,103 B 已解压帧，未获得编码线缆字节。由于页面断开，harness 无法经 UI 清理；仅删除其精确标记的两个 `~/.proma-dev` 合成会话索引项与合成文件，其他条目不变。详细证据见 `docs/personal/changelog.md`。
- 压缩握手为 iPhone/Android Chromium UA 验证，不代表 iOS Safari 真机验收；CDP 当前不暴露 WebSocket 压缩后的线上 payload 字节。

### 蜂窝网络：自建 DERP 中继 + Mac 侧阻断外网直连 UDP（2026-09-29）

- **根因**：国内移动蜂窝网络对个人设备之间的直连 UDP（WireGuard）限速，实测 Mac→手机约 0.5 Mbps；Wi-Fi 同局域网不受影响。Tailscale 只要直连可达就一直走直连，不按速度选路（上游 issue #2270/#3579 未实现），所以需要“让外网直连失败”。
- **中继**：国内云服务器（腾讯云轻量，3 Mbps 固定带宽）运行 `derper`（版本与服务器上的 tailscale 一致），IP + 自签证书，`-a :<DERP 端口> -http-port -1 -stun -stun-port 3478 -certmode manual -verify-clients`，systemd 服务 `derper.service` 开机自启；服务器以 `derp-gz` 加入 tailnet（后台已关闭密钥过期），供 `--verify-clients` 校验。防火墙只放行 DERP 的 TCP 端口与 UDP 3478。
- **Tailscale 后台 Access controls**：`derpMap` 新增 900 号区域（HostName/IPv4 为服务器 IP、DERPPort、STUNPort、`CertName: sha256-raw:<指纹>`），**2026-09-29 已改为 `OmitDefaultRegions: true`，仅保留自建区域 900**。此前 iPhone 选择官方香港区域导致蜂窝不可用；改为仅自建区域后用户确认恢复。**无官方中继兜底**，自建中继故障时依赖中继的远程访问会中断（用户已接受）。
- **不能给官方区域加 `Avoid`（2026-12-12 实测）**：曾计划在 `derpMap.Regions` 追加 27 个官方区域并设 `"Avoid": true`，让 Home 仍只能是 900、只在联系 Home 在官方区域的共享节点（Rockmount 的 dev-mini）时才连官方中继。管理台保存时报 `Error: invalid region ID 21; must be in range [900,999]`：策略文件中的自定义区域只能使用 900–999，官方区域只能整体保留或省略（或按区域号置 `null`），不能改属性。改用 9xx 号重新声明官方服务器也无效，因为对端 Home DERP 按区域号匹配。本次未保存，策略保持原样。dev-mini 维护通道目前仍只依赖直连（Mac 侧 `com.proma.direct-peers-update` 每 5 分钟刷新 pf 白名单）。
- **Mac 侧 pf 规则**：`/etc/pf.anchors/proma-derp`（挂在系统自带的 `com.apple/*` 锚点下，不改 `/etc/pf.conf`），只作用于 Tailscale 本地 UDP 端口 41641：放行到局域网/私有地址与中继 STUN，其余丢弃；由 `/Library/LaunchDaemons/com.proma.derp-pf.plist` 开机加载（最多重试 12 次，日志 `/var/log/proma-derp-pf.log`）。效果：手机用蜂窝时经中继（TCP/TLS），同一 Wi-Fi 下仍直连。
- **核对**：`tailscale netcheck` 最近 DERP 为自建区域；`tailscale ping <手机节点>` 显示 `via DERP(<区域代码>)`；`sudo pfctl -a com.apple/proma-derp -s rules` 列出 3 条规则。
- **回退**：`sudo launchctl bootout system /Library/LaunchDaemons/com.proma.derp-pf.plist; sudo pfctl -a com.apple/proma-derp -F all; sudo rm /Library/LaunchDaemons/com.proma.derp-pf.plist /etc/pf.anchors/proma-derp`（恢复直连）；当前不会自动回落官方中继。恢复备用路径需用户在管理台重新允许官方区域，或在评估直连可用性后撤销 pf 限制；仅删除 pf 规则不保证受限网络恢复。服务器地址、SSH 密钥与证书指纹只记在本机，不写入仓库。
- **成本与到期**：服务器首年特惠，续费按日常价；到期前比价，迁移只需重建 derper 并更新 `derpMap`。

#### 中继恢复资料与证书维护（截至 2026-09-29）

- 备份位置：外置硬盘 `proma 自建中继/`。包含 `derpmap-region-900.json`、`mac-pf/` 规则与启动项副本、`README.md` 恢复说明。按交接记录，备份配置与客户端实收配置一致，证书指纹与服务器一致。
- **备份边界**：不含服务器证书、私钥、derper 配置与安全组规则；不能把它视为完整服务器备份。后续补备份应使用受保护的存储流程，禁止提交到公开仓库。
- 当前证书到期：**2027-09-29 09:22:34 UTC（北京时间 17:22:34）**；客户端是否强制验证有效期尚未确认，不依赖该不确定性继续使用。已安排 2027-08-01 09:00（北京时间）续期日程与提醒。续期须同步更新 `CertName`、验证连接、更新备份，避免仅服务器换证导致客户端指纹不匹配。
- Shadowrocket 内置 Tailscale **没有区域选择选项**。“始终使用 DERP”只禁止直连，不选择区域；保持关闭，避免 Wi-Fi 局域网也绕中继。当前规则分流设置不需改动。
- 服务器 IP、证书指纹、部署端口等具体值以本机受保护配置及外置备份为准，不在公开仓库新增这些值。

### 真实备份会话的受限开发导入（2026-09-30）

- 工具：`scripts/personal/import-session-workspace.py`。默认只做 dry-run；显式 `--apply` 仅接受位于本机 `~/.proma-switch-backups/` 下的来源、唯一目标 `~/.proma-dev`，且目标目录必须不存在。应用前先将现有开发根改名保留，不能覆盖。
- 数据范围：会话索引中单个指定工作区的条目、对应工作区元数据及匹配的会话 JSONL；不复制工作区项目文件、渠道、Settings、Automation、Bridge、MCP、OAuth、Keychain、授权设备或推送订阅。旧开发实例的既有测试设备仅从其保留目录选择性恢复，不从备份取授权数据。
- 导入过程中，JSONL 与元数据中对 `~/.proma/` 的路径引用改写为 `~/.proma-dev/`。新根与目录权限为 `0700`，文件为 `0600`。Web Remote 启动前必须设成 `workspaceScope: "allowlist"`，只列所需的一个工作区；未完成配置和审计前不得启用 Tailscale Serve。
- 2026-09-30 本地受限导入结果：备份目标工作区索引 830 条会话、826 个匹配 JSONL（535,645,225 B）；目标真实会话 JSONL 为 41,914,743 B。安全审计确认导入根仅有会话/工作区数据及最小 Web Remote 配置，且没有遗留正式 `/.proma/` 路径引用。附件、Pi runtime artifact、项目文件及其他 4 个工作区的会话数据均未导入，因此历史中指向这些缺失资源的旧引用不保证可打开。
- **0.5 Mbps 压力测试（不是当前网络代表值）**：iPhone UA Chromium，经开发 Serve；下行 524,288 bit/s、50 ms RTT、上行 1,048,576 bit/s。真实 830 条会话列表约 459,730 B responseUtf8、613,300 B 应用层发送，fresh-list 调用约 10,135 ms；41,914,743 B 真实会话历史首次显示约 4,349 ms。历史 IPC 约 197,907 B responseUtf8 / 应用层计量、CDP 解压 WebSocket payload 140,728 B；deflate 估算 58,844 B、bufferedPeak 2,796,190 B。CDP 解压 payload 与应用层计量都不是压缩线缆字节；`wireBytes` 为 `null`。
- **当前链路验收目标（2026-09-30 用户提供）为 3 Mbps 中继**，0.5 Mbps 只作压力测试，不得用来代表当前体验。已按用户批准的临时启动措施启动隔离开发实例；正式版 PID `83615`、17888 与 443→17888 保持不变。开发启动器 PID `82401`，Vite 5173；Web Remote 17889 由 Electron 子进程提供，Tailscale Serve 8443→17889。全量构建后 Electron 子进程 PID 更新，启动器保持运行，开发端口与 Serve 路由仍在线。
- 3 Mbps/1 Mbps/50 ms 的 `iphone:real-history` **通过**：授权视图 830 条；目标 JSONL 41,914,743 B；列表 responseUtf8 **459,810 B**、appSent **613,404 B**、调用耗时 **1,785 ms**；历史首次显示 **4,346 ms**，history responseUtf8 **2,096,331 B**、appSent **2,796,367 B**。`wireBytes` 不可测，CDP payload/应用层计量不等于线缆字节。
- 同条件 `iphone:idle-session-sync` **通过**：观测 **182,556 ms**；窗口内列表调用 **0**、响应 **0 B**、发送 **0 B**。初始化列表为 2 次请求、responseUtf8 **919,619 B**、appSent **1,226,805 B**。
- `iphone:session-sync` 在本轮最终尝试因 Chromium CDP `Runtime.evaluate` 3,500 ms 超时（`page_unresponsive`）未完整结束，故不标为通过。更早的一次完整 3 Mbps run 中，新建/草稿推广/改名/外部更新/删除/归档/恢复/重连可见、越权创建拒绝、entryBindings 可读等断言均通过；归档 API 调用约 **8,007 ms**，可见移除约 **1 ms**，恢复 API **67 ms**。服务端 `agent:toggle-archive` handler 仅 **24 ms**，同窗口发生 1 次全量 `agent:list-sessions`（responseUtf8 **460,162 B**、appSent **613,873 B**，CDP 收帧合计 **2,864,075 B**）；因此慢值来自 3 Mbps 下重连权威快照与归档计时重叠，不是归档写索引回归。重连全量快照是本批设计，其 3 Mbps 成本留作已知项，本轮不改主进程。
- 异常按动作前基线分别统计：真实历史与空闲 suite 均为基线 **2** 条已知 `WebAssembly.instantiate`/CSP 异常、新增 **0**。完整 session-sync run 记录基线 2、新增同类 CSP 1；父会话确认这是安装版也存在的独立 CSP 缺陷，不放宽 CSP、不加 `unsafe-eval`，按要求继续计数并作为已知非阻塞项单列。准确 HTTP 429 状态数为 **0**；此前裸数字匹配是误报。
- 会话完整性：suite 后两条最新 harness 自建会话已通过应用 `deleteAgentSession` API 清理；索引回到 **830** 条，826 个 JSONL 总字节 **535,970,089 B**。清理后 canonical session SHA-256 `090d9a28…467c7149`、JSONL 集合 SHA-256 `71688f45…43a53cac` 与测试前（dev 启动后）相同。0.5 Mbps 旧压力数据：列表 responseUtf8 **459,730 B**、appSent **613,300 B**、fresh-list **10,135 ms**；41,914,743 B 历史首屏 **4,349 ms**。这些旧数值与本轮 3 Mbps 实测分开记录。
- 子任务/自动化分组、越权移出只发 ID-only remove、旧快照不复活由会话管理器/Renderer/full-ui 单测覆盖；本轮没有独立桌面进程与真机 iOS Safari 双客户端 E2E。Smoke/attachments 因隔离 dev 无渠道而未运行。

### 会话元数据增量事件契约（2026-09-30）

- `agent-session-manager.ts` 的索引写入点是会话元数据增量的单一事件源；按每次持久化索引前后的安全投影生成 upsert/remove。投影含 renderer 实际用到的 `parentSessionId`、`rootSessionId`、`sourceDelegationId`、`delegationStatus`、`sourceAutomationId`，以保持子会话树、运行状态和自动任务分组；不读取这些字段的 `delegationRole`、`delegationDepth`、`automationGraduated` 不随事件下发。
- 事件携带 main-process boot UUID `epoch` 与单调 `sequence`。可清除的列表分类字段通过 `clearedFields` 显式标记，防止客户端浅合并后残留旧关系/分组；不下发 `delegationGoal`、`piSessionFile`、`piEntryBindings`、凭据、secret、绝对路径或其他未列入投影的字段。
- `agent:session-metadata-changed` 在 full-ui 分级表中是 `read/workspace`。服务器按当前 workspaces allowlist 定向过滤；会话移出已授权范围时只发送此前允许列表的 `remove` + session ID，不发送标题或目标工作区；目标工作区未授权的新增/更新、未授权会话删除均拒绝。
- Renderer 的 revision journal 记录每次增量；所有列表快照写入使用请求开始时的 revision，并重放请求进行期间到达的增量。cursor 按 `epoch`/`sequence` 检查顺序：新 main-process epoch 可从 sequence `1` 开始；切换后将旧 epoch 记为 retired，迟到的旧 epoch 事件会被拒绝，不能回滚 cursor。WebSocket 重连会回取 active/archive 权威快照，但不清零已识别 epoch 的顺序。归档视图、active 列表、标签与删除后选中态共用增量路径；草稿保持隐藏，删除与工作区移出都清理本地条目；同 ID 后续合法 upsert 会清除删除标记。
- 删除标记与增量 journal 均最多保留 8,192 条。若非常旧的 snapshot 在 journal 超限后才返回，将丢弃该 stale snapshot、保留当前列表并等待下一次权威同步，不用不完整历史覆盖现有状态；同 ID 的后续合法 upsert 会解除 tombstone。单测覆盖旧快照晚到改名/删除、epoch 重启、移出范围和恢复、清除字段、cursor/journal 两种消费顺序及保留上限 fail-closed。
- 端到端状态（2026-09-30）：Chromium iPhone UA 通过 Web Remote 对本轮自建 session 执行实时改名/归档/恢复/删除和断线重连；main-side 操作通过 raw IPC 模拟，不是独立桌面 UI 或真机 iOS Safari 双端操作。`session-sync` 完整 run 的交互断言可通过，但最终批准的尝试在删除后等待侧栏状态时遇到 CDP page_unresponsive，因此本轮整体标为“部分验证/最终尝试未通过”。越权创建拒绝已在 suite 覆盖；授权移出只收到 ID-only remove、子会话/自动任务分组和迟到快照删除不复活由 `full-ui-security`、session-manager 与 Renderer reducer 单测覆盖。跨工作区真实移动及实体手机仍未 E2E。
- 最终离线状态核对（2026-09-30）：开发端口 17889/5173 无监听，临时 Tailscale Serve 8443 已关闭；只保留安装版 17888 的既有 Serve 路由，未尝试启动或停止任何应用进程。

## 开发验证注意（2026-10-30）

- dev 实例的 Web Remote（8443 / 17889）提供的是**构建产物** `apps/electron/dist/renderer` 和 web-preload，不走 vite 热更新。改了 renderer 或 shim 之后，要先运行 `bun run build:renderer`（以及 `build:web-preload`），手机端和 harness 才能拿到新代码。否则会测到旧代码，比如 10-30 复制修复第一次实测时就出现了这种情况。
- harness 跑到会渲染代码块的套件（如 `copy`）时，会把已知的 WebAssembly CSP 拦截（backlog 后续待办 #9）计为 new-action exception，整体结果标为 FAIL。判断时要看该套件自己的断言字段，例如 `result.copy.clipboardHasMarker`。

