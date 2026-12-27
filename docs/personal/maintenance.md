# Proma 个人版 · 双方共同维护约定

> 适用于两位维护者：**Proma**（个人版应用内的 Agent，日常维护）与 **Claude Code**（外部维护者，只在 Proma 需要退出或无法工作时接手）。本文件是双方共用的规则来源；`CLAUDE.md` 与 Proma 的工作说明都引用本文件，不各自复制。
> 事实记录仍以 `PERSONAL.md` 为准，操作步骤以 `docs/personal/*-runbook.md` 为准。

## 1. 分工

| 环节 | Proma | Claude Code |
|---|---|---|
| 周检（每周一 09:30，定时任务“Proma 个人版 · 官方版本周检（只读）”） | ✅ | — |
| 评估周检、在 `sync/YYYY-MM-DD` 合并官方正式 tag、测试、构建 | ✅ | — |
| 开发实例验证（桌面对话、EgoBrowser、手机回归 17889 + 临时 8443 转发，见 `CLAUDE.md` §6） | ✅ | — |
| 打包 `bash scripts/personal/package-personal.sh` | ✅ | — |
| 小功能、文档、`PERSONAL.md` 记录、推送 | ✅ | — |
| 合并或写安装申请前的 Codex 独立代码审查（§4.3） | ✅ | — |
| 写安装申请（§3） | ✅ | — |
| 安装 `install-update.sh`、安装后本机实测与安装版手机验收、写安装结果 | — | ✅ |
| 应用打不开、白屏、数据异常、回滚与恢复（`fallback-runbook.md`） | — | ✅ |

原则：Proma 不能替换正在运行的自己，也无法在自身故障时自救；这两类由 Claude Code 负责，其余由 Proma 负责。

## 2. 单写者规则

- 同一时间只有一方修改仓库。Proma 写出安装申请后即停止改动仓库，直到读到对应的安装结果。
- Proma 可能有多个会话同时维护。每次提交或推送前（不只开工时）都要查看交接单目录：存在没有对应 `install-result-*` 的 `install-request-*` 时，不提交、不推送（包括只改文档的提交）。2026-10-31 曾有一个会话在另一个会话发起的安装进行中推送了文档提交。
- Claude Code 只在自己的 `install/*`、`recover/*` 或 `docs/*` 分支上写，`--no-ff` 合并进 `personal` 后推送。
- 紧急例外：Proma 无法启动时，Claude Code 直接接手，无需安装申请；恢复后在安装结果中说明。
- 每次开工先 `git fetch` 并确认 `personal` 与 `origin/personal` 一致、工作区干净；不一致先停下报告用户。

## 3. 交接单

目录：`~/.proma/agent-workspaces/default/workspace-files/.context/proma-personal/handoff/`（本机，不入库；用户已同意双方在此目录读写交接单）。

**安装申请** `install-request-YYYY-MM-DD[-N].md`（Proma 写）：

```markdown
# 安装申请 YYYY-MM-DD
- 安装包：apps/electron/out/mac-arm64/Proma.app
- personal-build.json：version=…，commit=…（应等于 personal HEAD）
- personal HEAD / 是否已推送：…
- 改动摘要：…
- 改动类型：应用代码 是/否；数据格式变化 是/否（CONFIG_VERSION 等）；运行时依赖变化 是/否
- 打包日志：/tmp/…log；测试 pass/fail/error：…（基线见 PERSONAL.md）
- 开发实例验证结果：桌面…；手机回归（android/iphone/attachments）…
- Codex 独立审查（§4.3）：发现 N 条，各条处理结论…（详见 changelog）；或跳过原因…
- 安装后需重点验证：…（如新增路由、IPC 通道、图标、定时任务）
- 已知风险与回滚要点：…
```

**安装结果** `install-result-YYYY-MM-DD[-N].md`（Claude Code 写）：结论（成功/回滚/未执行）、复核项结果、安装脚本退出码、快照对比、安装版手机验收结果、遗留事项；同时在 `docs/personal/changelog.md` 末尾追加记录并推送。

Claude Code 接手安装时只做必要复核：包内 marker commit 等于 `personal` HEAD 且已推送；`codesign --verify --deep --strict` 通过，且签名身份为本机固定证书 `Proma Personal Code Signing`（`codesign -dv` 显示 `Authority=Proma Personal Code Signing`，`codesign -d -r-` 的 designated requirement 含 `certificate leaf`；不得为 adhoc）；包内无 `app-update.yml`；打包日志测试数不超过基线；申请中列出的“需重点验证”项在包内可见（如 asar 内代码、`Contents/Resources` 文件）。任一不符则不安装，写安装结果说明原因。

## 4. 硬性规则（双方共用）

- **数据**：绝不删除、覆盖 `~/.proma` 或任何备份；需要替换时先 `mv` 改名保留。任何恢复数据、写入 `~/.proma`（交接单目录除外）的操作先向用户说明影响并取得同意。
  - 唯一例外（用户 2026-09-27 同意，2026-12-27 轻量化升级）：`install-update.sh` 备份 `~/.proma` 时优先使用 macOS APFS 零空间克隆（`cp -cR -p`，不支持时自动回退 `cp -a`），常规应用代码升级默认使用 `verify-backup.py --core-only` 校验核心配置/SQLite/memory/skills/web-remote（涉及数据格式迁移时传 `--full-verify` 做全量逐文件 SHA-256），健康观察窗口默认 15 秒（`--health-seconds` 可调）。安装成功后默认不再向外置硬盘复制全量副本，仅在本机 `~/.proma-switch-backups/20*` 保留最新 `--keep-local`（默认 `2`）份克隆备份，并将更早的超额本机旧备份**移入废纸篓**（`$HOME/.Trash`，不直接永久删除，用户可自行清空或恢复）；如需将旧备份归档至外置硬盘，可显式传入 `--archive-dir <目录>`（仍要求 `ditto` + `verify-backup.py --preset proma-backup` 校验通过后才删本机副本）。定期存储体检/瘦身使用 `scripts/personal/prune-proma-storage.sh`（默认只读预览，用户确认后加 `--apply` 按白名单清理超额旧备份、失败应用包、旧 dev-fixture 与超期会话工作台缓存/`wt-*`，绝不触碰 `workspace-files/`、聊天记录、`attachments/`、`plan/`、`memory/`、`skills/` 与核心配置）。其他任何删除备份的操作仍须用户逐次同意。
- **版本**：`apps/electron/package.json` 的 `version` 必须等于所跟随的官方 tag，不得自行递增。只同步官方正式 tag，不追 `upstream/main` 零散提交。
- **官方安装包**：不要下载或安装官方 Proma（同名同 ID，会覆盖个人版）。个人版必须保持官方自动更新关闭。
- **同 bundle ID 的旧副本**：任何位置（外置硬盘、备份目录）存放的旧 Proma `.app`（官方版或旧个人版）一律改名为 `.app.disabled` 或只保留 zip；`/Applications/Proma.app` 与 `~/.proma-switch-backups/previous/Proma.app` 之外不留可被 LaunchServices 登记的 `.app` 目录。原因：同一 `com.proma.app` 登记多个不同签名副本时，macOS TCC 解析到不同副本并反复改写授权记录，导致“想访问文稿文件夹”反复弹窗（2026-09-27 实测）。
- **Git**：不 `push --force`，不 `reset --hard` 已推送分支；一件事一个分支，`--no-ff` 合并；每个提交信息末尾唯一一行 `Made-with: Proma`，不加 Co-Authored-By；提交邮箱用仓库已配置的 noreply。
- **公开仓库**：不提交密钥、令牌、`/Users/<用户名>` 绝对路径、IP、Tailscale 主机名与设备名、邮箱；推送前扫描 diff。
- **进程**：禁止 `pkill` / `killall`；只按 PID 结束进程，且先征得用户同意。
- **输出**：不打印密钥与 API Key；读取配置只取需要的字段。
- **安装与重启**：安装、替换应用、退出 Proma 只由 Claude Code 在用户在场并同意时执行；Proma 不得运行 `install-update.sh`。
- **写数据目录的 LaunchAgent（2026-11-29 起）**：用户级 LaunchAgent 若在备份期间写 `~/.proma`（例如 `com.proma.buyer-cs-pull` 每 60 s、`cool.proma.ops-dashboard` 每 300 s、RockMount 定时作业，清单以脚本检测为准），`verify-backup.py` 会报 mismatched 而中止安装（2026-11-29 第一次安装即因此失败）。`install-update.sh` 在退出应用与备份之前扫描 `~/Library/LaunchAgents/*.plist`，凡 `Program`/`ProgramArguments`/`WorkingDirectory`/`StandardOutPath`/`StandardErrorPath`/`EnvironmentVariables` 引用数据目录且已加载的作业：默认列出并 `exit 5`，什么都不改；经用户同意后加 `--pause-launch-agents` 重跑，脚本等它们空闲（`--agent-wait`，默认 120 s，超时 `exit 5` 且不暂停任何作业）后 `launchctl bootout`，健康检查后 `bootstrap` 恢复，出错、回滚、信号中断时也恢复；恢复失败打印 `WARN` 与手动命令。日志里逐个出现 `launch-agent paused/resumed <Label>`，安装结果中应核对两者成对。 **常驻作业（2026-12-02 起）**：`KeepAlive` 为真且没有任何定时/按需触发键（`StartInterval`、`StartCalendarInterval`、`WatchPaths` 等）的作业（如 `com.rockmount.ops`）只打印 `launch-agent resident`，不暂停、不阻断安装；它只在客户 Bot 调用写工具时才写数据目录。因此**安装尽量放在北京时间 01:00–06:00 低峰，并避开 02:00–02:55**（`daviena-buyer-1` 02:10、`xiong-buyer-1` 02:40；launchd 卸载期间到点的日历作业恢复后不补跑，07:00 起 RockMount 日常作业开始；截至 2026-12-07 共 1 个常驻 + 16 个可暂停作业）；若备份期间恰被写入，`verify-backup.py` 会安全中止并提示常驻作业名，稍后重跑即可，不要手动 bootout 常驻服务。作业清单以脚本检测结果为准（2026-12-02 为 1 个常驻 + 7 个可暂停）；无法解析的第三方 plist 只汇总一行。不给备份校验加白名单。残余风险：最后一次空闲检查到 `bootout` 之间有毫秒级窗口，作业恰好被定时器拉起时会被中断。
- **启动环境（2026-11-08 起）**：用 `open` 启动 Proma 时，新进程会继承**调用者 shell 的全部环境变量**，不是 launchd 的环境。所以维护会话若是在 `launchctl setenv PROMA_…` 之后启动的，即使已 `launchctl unsetenv`，它的 shell 里仍有该变量，直接 `open` 启动的 Proma 会带着它（2026-11-08 安装 `3a2da9d6` 时 `PROMA_PERSONAL_GOAL_MEMORY=1` 因此进了新进程）。`install-update.sh` 已改为经 `launch-env.sh` 启动：清除调用者环境中的全部 `PROMA_*` 及已知个人版/开发开关，只沿用 `launchctl getenv` 的值，启动后用 `ps eww` 自检并打印变量名（不打印值），出现非 launchctl 来源的 `PROMA_*` 时打印 `WARN`。**安装之外手动重启 Proma 时**同样不要直接 `open`：用 `env -u <变量> open -na /Applications/Proma.app`，或在一个 `launchctl unsetenv` 之后新开的终端里启动，然后 `ps eww -o command= -p <PID>` 确认。注意：非 `PROMA_*` 的调用者变量（如 Claude Code 的 `CLAUDE_CODE_*`、`ANTHROPIC_BASE_URL`、代理变量）目前仍会被继承，见 backlog #21。
- **网络**：git 用 `GIT_TERMINAL_PROMPT=0 perl -e 'alarm 120; exec @ARGV' git -c http.proxy=http://127.0.0.1:7897 ...`；其他下载设 `HTTPS_PROXY=http://127.0.0.1:7897`；bun 在 `~/.bun/bin`（先 `export PATH="$HOME/.bun/bin:$PATH"`）；macOS 无 `timeout`，用 `perl -e 'alarm N; exec @ARGV'`。

## 4.1 同步策略（用户 2026-09-28 决定）

- 目前继续完整跟随官方正式 tag（方案 A），同时尽量减少对上游文件的改动面。
- 触发条件（周检“同步策略”小节自动报告）：最新正式 tag 距今 ≥ 8 周，或冲突试探冲突文件 > 30。任一触发即建议切换为“独立维护、只挑选性引入上游改动”（方案 B），由用户决定。
- 无论 A/B，`~/.proma` 数据格式保持与开源上游兼容，保留回退官方开源版的可能；不考虑迁往商业版。

## 4.2 源码与依赖备份（用户 2026-10-29 决定）

- 远端除 `origin`（公开 fork）外，另有私有、非 fork 的镜像 remote `archive`。它保存全部分支、tag，以及官方 `upstream/*`（放在 `refs/heads/upstream/*` 下），不受官方仓库删除、改私有或 fork 网络下架的影响。
- `origin` 额外配置了 `archive` 作为第二个 push URL，所以每次 `git push origin …` 都会同时推到镜像。
- `scripts/personal/backup-source.sh`（需设置 `PROMA_SOURCE_BACKUP_DIR`）负责以下几件事：
  - 拉取官方 refs，并把全部 refs 推到 `archive`；
  - 有任何 ref 变化时，在备份目录写一个 `git bundle --all` 并校验；
  - `bun.lock` 变化时，打包 bun 安装缓存和 Electron 下载缓存，用于新机离线安装：`BUN_INSTALL_CACHE_DIR=<解压目录>/cache bun install --frozen-lockfile --offline`。
  - 脚本从不删除文件。
- 备份目录位于外置硬盘（具体路径不写入仓库，见 Proma 自动化“个人版源码备份”）。外置硬盘未挂载时只推 `archive`。

## 4.3 独立代码审查（Proma 专用，用户 2026-11-01 决定）

- **何时做**：Proma 改动 `apps/`、`packages/` 或 `scripts/personal/` 下的代码时，在开发实例验证之后、合并进 `personal` 或写安装申请之前做一次。纯文档改动可跳过。
- **怎么做**：用 Proma 工作区 Skill `codex-code-review`（`~/.proma/agent-workspaces/default/skills/codex-code-review/`）；功能分支用 `--base personal`，并传入 `--rules docs/personal/review-rules.md`。审查在临时快照中只读进行，不切换、不写入本仓库，不影响单写者规则。
- **处理**：Proma 逐条核实，结论（采纳/反驳/暂缓及理由）写入 `docs/personal/changelog.md`，暂缓项进 `backlog.md`；修复后针对性复审最多 2 轮。安装申请中写一行审查结论（§3 模板）。
- **Claude Code 不使用该 Skill**：它的安装复核（§3）和自身审查方式不变。

## 5. 文档规则（SSOT）

- 每类事实只有一个权威位置：当前基线、与上游差异、同步规则 → `PERSONAL.md`；完整变更历史 → `docs/personal/changelog.md`；共同维护规则 → 本文件；Claude Code 的职责细节 → `CLAUDE.md`；操作步骤 → `docs/personal/*-runbook.md`；手机访问 → `docs/personal/web-remote.md`；待合入分支、后续待办、真实负载测试触发条件与 dev 数据约定 → `docs/personal/backlog.md`；代码审查关注点 → `docs/personal/review-rules.md`（审查流程本身在 Proma Skill `codex-code-review`，不在仓库内）。其他文档引用，不复制。
- 变更记录只追加（`## YYYY-MM-DD: ...`），不改写历史；旧记录有误用新记录更正并写明更正了什么。
- 改动影响权威内容时，同一提交内同步更新对应文档，并在 `docs/personal/changelog.md` 追加记录，写明改了哪些文档。
- 验证、审查、故障处理结果直接写入变更记录，无需询问：方法、实测证据、通过项、缺陷项、待办。
- 手机端界面适配的桌面体验通过右侧工作区“iOS 模拟器”标签完成；手机 web-remote 不可见该入口，相关 simulator IPC 必须在分级表中标记 denied。
- 周检报告、日志、对话、交接单都是快照；与 SSOT 冲突时以 SSOT 为准，并修正过时的一方。
