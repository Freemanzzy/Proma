# Proma 个人版 · 故障回退手册（给 Claude Code 执行）

> 用途：个人版 Proma 更新后无法启动或无法正常工作时，由 **Claude Code（Claude 桌面版中的 Claude Code，或终端 `claude`）** 按本手册诊断、回退、恢复。Proma 自身此时可能不可用，所以本手册不依赖 Proma。
>
> 状态：安装脚本、打包名与备份目录属于“切换计划”的设计，切换完成后以仓库中实际脚本为准。本手册与实际不一致时，先读仓库 `PERSONAL.md` 当前状态，再查 `docs/personal/changelog.md` 最新记录，并在报告中指出差异。

---

## 0. 给 Claude Code 的硬性规则（先读完再动手）

1. **先诊断、后操作**。每一步都先打印将要执行的命令与理由；任何删除、覆盖、恢复数据的操作，必须先向用户说明影响并取得明确同意。
2. **永远先备份当前状态再回退**：回退前把当前 `~/.proma` 另存一份（即使它已损坏），命名带时间戳，放在 `~/.proma-switch-backups/`。
3. **禁止**：`rm -rf ~/.proma`（只允许 `mv` 改名保留）；`pkill` / `killall`（只按 PID 结束确认属于个人版 Proma（/Applications/Proma.app） 的进程）；`git push --force`；修改或删除任何备份文件；把密钥、令牌、API Key 打印到输出或写进文件。
4. **不要从官网下载或安装官方 Proma**：个人版与官方版同名、同应用 ID（`com.proma.app`），官方安装包会直接覆盖个人版，且官方版会自动更新并把数据迁移到更高版本。判断当前 `/Applications/Proma.app` 是否为个人版：看 `Contents/Resources/personal-build.json` 是否存在（个人版打包时写入，含版本、提交与构建时间）。
5. 需要网络（git、bun install）时使用代理：`export HTTPS_PROXY=http://127.0.0.1:7897`；git 使用 `git -c http.proxy=http://127.0.0.1:7897 ...`；命令加超时，疑似卡住就停止并报告。
6. 结束时给用户一份中文报告：发生了什么、做了哪些操作、当前版本与数据状态、还剩什么问题。

---

## 1. 关键位置

| 项目 | 位置 |
|---|---|
| 个人版应用 | `/Applications/Proma.app`（切换后） |
| 上一版应用（安装脚本保留） | `~/.proma-switch-backups/previous/Proma.app`（2026-09-27 起；不再放进 `/Applications`，避免与当前版本共享同一 bundle ID 导致 TCC/LaunchServices/Spotlight 误指向旧包）。安装脚本替换已存在的上一版时会先移入 `$HOME/.Trash`（可自行清空），不会直接删除 |
| 用户数据 | `~/.proma`（个人版切换后直接使用） |
| 开发/预演数据 | `~/.proma-dev`（与正式数据隔离） |
| 更新前自动备份 | 最新一份在 `~/.proma-switch-backups/<时间戳>/`（安装脚本在替换应用前生成）；更早的由安装成功后自动归档到外置硬盘 `/Volumes/Lexar ssd 2tb/proma 备份/switch-backups/<时间戳>/`（校验通过才删本机副本；硬盘未挂载时留在本机） |
| 切换期早期备份与官方版存档 | 外置硬盘 `/Volumes/Lexar ssd 2tb/proma 备份/switch-backups-20260926/`（4 份 09-26 更新前备份、`official-Proma-0.19.58.app`、官方更新缓存）；本机只保留最新一份更新前备份 |
| 外置硬盘完整备份 | `/Volumes/Lexar ssd 2tb/proma 备份/*.zip`（`proma-backup` Skill 生成；未挂载时用 `diskutil list` 找到卷后 `diskutil mount <设备>`） |
| 源码仓库 | `~/Documents/proma-personal`（`personal` 分支；SSOT：`PERSONAL.md`） |
| 官方上游 | remote `upstream` = proma-ai/Proma；个人版 remote `origin` = Freemanzzy/Proma |
| 日志 | 用户数据日志 `~/.proma/logs/`；个人版主进程文件日志 `~/Library/Logs/@proma/electron/main.log`（`app.getPath('logs')/main.log`，事件级脱敏、轮转）；开发实例日志 `/tmp/proma-personal-dev-webremote.log` |
| 工具 | bun：`~/.bun/bin/bun`（先 `export PATH="$HOME/.bun/bin:$PATH"`） |

---

## 2. 诊断（只读）

**先判断阶段**：`ls /Applications/Proma.app/Contents/Resources/personal-build.json`
- 不存在 → 仍是官方版（并存期或切换失败已回退）。个人版问题只影响开发实例（`~/.proma-dev`），不要动 `/Applications` 与 `~/.proma`；§3 不适用。
- 存在 → 已切换，按下文处理。
- 对照基线：`~/.proma-switch-backups/pre-switch-snapshot.json`（切换前）与每次更新备份目录里的快照；`python3 scripts/personal/health-snapshot.py ~/.proma --output /tmp/now.json && python3 scripts/personal/health-snapshot.py --compare <基线> /tmp/now.json`。安装启动可能清理未使用草稿；只有减少的会话 ID 与 `--since` 之后生成的 `backups/draft-cleanup-*.json` 中 ID 并集完全相同，且备份条目全部为草稿时，安装脚本才会接受该差异；其他字段仍必须一致。
- 2026-10-08 之前写入的快照没有 `sessions.ids`；与新快照比较时 `--compare` 自动只比会话数量并输出 `SNAPSHOT MATCH (legacy snapshot without sessions.ids; compared counts only)`，数量不同仍报 DIFF。
- 周检报告只是生成时刻的快照；同步完成后以 `PERSONAL.md` 为准。

```bash
# 应用与版本
ls -la /Applications | grep -i proma
defaults read "/Applications/Proma.app/Contents/Info.plist" CFBundleShortVersionString
defaults read "/Applications/Proma.app/Contents/Info.plist" CFBundleIdentifier
cat "/Applications/Proma.app/Contents/Resources/personal-build.json"   # 不存在 = 不是个人版

# 进程（确认命令行属于个人版 Proma（/Applications/Proma.app） 再考虑处理）
ps -axo pid,lstart,command | grep -i "Proma" | grep -v grep

# 仓库状态
cd ~/Documents/proma-personal && git status -sb && git log --oneline -5
grep -n '"version"' apps/electron/package.json

# 数据格式版本（只读 version 字段，不输出其他内容）
python3 - <<'EOF'
import json, os
for f in ["channels.json", "agent-sessions.json", "automations.json", "settings.json"]:
    p = os.path.expanduser(f"~/.proma/{f}")
    if os.path.exists(p):
        d = json.load(open(p)); print(f, d.get("version") if isinstance(d, dict) else "(list)")
EOF
sqlite3 ~/.proma/planning.db "PRAGMA user_version;"

# 最近错误
ls -t ~/.proma/logs | head -3
tail -200 "$HOME/.proma/logs/$(ls -t ~/.proma/logs | head -1)" | grep -iE "error|fatal|无法|失败" | tail -40
tail -200 "$HOME/Library/Logs/@proma/electron/main.log" 2>/dev/null | grep -iE '\[FATAL\]|\[ERROR\]|startup' | tail -40
python3 scripts/personal/health-snapshot.py "$HOME/.proma"

# 可用备份
ls -lt ~/.proma-switch-backups/ 2>/dev/null | head
ls -lt "/Volumes/Lexar ssd 2tb/proma 备份/" 2>/dev/null | head
```

判断故障类型：

| 现象 | 类型 | 去哪一节 |
|---|---|---|
| 应用打不开、白屏、启动即退出，日志有代码错误 | A 应用损坏 | §3 |
| 应用能打开，但报“数据版本高于当前 Proma”、会话/渠道/Todo 丢失或读不了 | B 数据问题 | §4 |
| 仅手机访问、某个个人版功能异常，桌面主功能正常 | C 局部问题 | §5 |

---

## 3. 回退 A：恢复上一版应用

> **注意（2026-10-10 起）**：`previous` 若为 `b3a24028` 或更早含两段式 before-quit 的版本，该版本**正常退出可能半停**（日志只有 `before-quit stage=cleanup-complete`、无 `will-quit`，进程存活且 17888 不监听）。回退后再次退出时须按 PID 确认进程已结束，未结束则核对身份后按 PID 结束。`ac21c948` 起已修复。

> 换应用前先按 §4 第 2 步把当前 `~/.proma` 另存一份（`cp -a`，不移动），再换应用。两边版本相同时通常不需要恢复数据。

> **受限工作区（2026-11-15 起）**：`42b83249` 之前的版本（如 `21234fca`）不认识工作区 `externalAccess: 'confined'`，会把它当普通工作区运行，客户 Bot 将失去全部限制。回退到这类版本前，先检查 `~/.proma/agent-workspaces.json` 中有无 `"externalAccess": "confined"`（只读 `grep -c`）；有则先停用对应客户飞书 Bot（飞书设置中关闭该 Bot），或请用户在界面把该工作区改为“对其他工作区只读”，再换应用。截至 2026-11-15 正式数据中没有 confined 工作区；**截至 2026-11-29 已有 3 个**（Noir 记账、GLOBEAUTÉ 数据助手、Daviena bot），此检查必须执行。

1. 退出个人版（让用户手动退出；无响应时，确认 PID 的命令行属于 `/Applications/Proma.app` 后 `kill <PID>`，等待 10 秒）。
2. 保留坏版本、换回上一版（上一版应用位于 `~/.proma-switch-backups/previous/Proma.app`，不在 `/Applications`）：

```bash
cd /Applications
mv "Proma.app" "Proma.broken-$(date +%Y%m%d-%H%M%S).app"
cp -R "$HOME/.proma-switch-backups/previous/Proma.app" "Proma.app"
open "/Applications/Proma.app"
```

3. 如果上一版启动后报数据版本过高（新版已迁移数据），转 §4 恢复更新前备份。
4. 如果 `~/.proma-switch-backups/previous/Proma.app` 不存在：个人版上一版从仓库构建（§6）；需要退回官方版时，官方 0.19.58 存放在外置硬盘 `/Volumes/Lexar ssd 2tb/proma 备份/switch-backups-20260926/official-Proma-0.19.58.app`（用 `ditto` 复制回 `/Applications/Proma.app` 前先把当前应用改名保留），外置硬盘另有 `official-Proma-0.19.58-20260926.app.zip`。官方版会自动更新，放回后只在确需回退时打开。

---

## 4. 回退 B：恢复数据

> 恢复前检查：`df -h ~` 空间足够（≥ 备份大小 × 2）；zip 先 `unzip -t` 通过，并 `unzip -l <zip> | head` 确认顶层就是 `channels.json` 等（不是多一层 `.proma/`）；2026-09-26 之前生成的 zip 未保留符号链接（链接被展开为副本），恢复后需核对 Skill 链接。
> 恢复旧数据后首次启动：已过期的定时任务不会补跑（调度器顺延到下一个周期），但飞书/微信桥会立即连接；如担心重复处理，恢复后启动前请用户确认。

> 必须先取得用户同意，并先保存当前数据。

1. 退出个人版（同 §3 第 1 步）。
2. 保存当前数据（不删除）：

```bash
mkdir -p ~/.proma-switch-backups
mv ~/.proma ~/.proma-switch-backups/current-before-restore-$(date +%Y%m%d-%H%M%S)
```

3. 选择要恢复的备份（优先顺序）：
   - `~/.proma-switch-backups/<更新前时间戳>/`（安装脚本自动生成，最贴近故障前状态）：
     ```bash
     cp -a ~/.proma-switch-backups/<时间戳>/proma ~/.proma
     ```
   - 外置硬盘 zip（完整备份，含符号链接）：
     ```bash
     mkdir ~/.proma && cd ~/.proma && unzip -q "/Volumes/Lexar ssd 2tb/proma 备份/<文件>.zip"
     ```
4. 校验：

```bash
du -sh ~/.proma
python3 -c "import json,os;d=json.load(open(os.path.expanduser('~/.proma/agent-sessions.json')));print('sessions:', len(d['sessions'] if isinstance(d,dict) and 'sessions' in d else d))"
find ~/.proma -type l | wc -l      # 符号链接应存在（约 50 个 Skill 链接）
sqlite3 ~/.proma/planning.db "PRAGMA integrity_check;"
```

5. 启动与备份**匹配版本**的应用（备份在哪个版本下生成，就用哪个版本打开；更高版本可以打开，更低版本不行）。
6. 请用户确认：会话列表、渠道、Todo、定时任务是否齐全。

---

## 5. 局部问题（不回退整个应用）

- **渠道密钥读不出 / Keychain 被拒绝**：不要在应用里保存该渠道（会覆盖原凭据）；退出应用，重新打开并在 Keychain 弹窗点“始终允许”。2026-09-27 起个人版用固定证书 `Proma Personal Code Signing` 签名，授权可跨版本保留；若再次频繁弹出，检查包是否被 ad-hoc 签名或证书是否被删除/更换。
- **定时任务异常**：先看应用内该任务的运行记录与错误；依赖网页的任务个人版需使用 ego-browser（无内置浏览器）；不要批量启停，逐个经用户确认。
- **飞书 / 微信桥断开**：在设置中查看连接状态与错误；凭据失效（如 `app_id or app_secret is invalid`）需用户在应用内重新填写。
- **渠道登录过期（ChatGPT / xAI 等 OAuth）**：在设置中重新登录，不需要回退。
- **手机访问**：个人版由 `~/.proma/web-remote/config.json` 的 `enabled` 控制（不需要环境变量）；桌面“设置 → 远程连接 → 手机访问”可管理；检查 `lsof -nP -iTCP:17888 -sTCP:LISTEN` 的进程是否为 `/Applications/Proma.app`，以及 `tailscale serve status`。

- **手机页面空白**：`cd ~/Documents/proma-personal/apps/electron && bun run build:web-preload`，然后重启个人版。
- **手机提示需要配对**：手机的 Tailscale 设备名变了。在个人版“设置 → 远程连接 → 手机访问”里添加新设备名。
- **某功能在手机上无反应**：看日志中的“未分级通道”，在 `apps/electron/src/main/lib/web-remote/full-ui/channel-policy.ts` 分级（参考同类通道），走 §6 重新构建。
- 详见 `docs/personal/web-remote.md` 的排错表。

---

### 手机蜂窝访问异常（自建中继 / pf 规则）

- 现象：手机蜂窝下打不开或极慢，Wi-Fi 正常。先 `tailscale ping <手机节点>` 看路径；当前 `OmitDefaultRegions: true`，仅有自建区域，**不会自动回落官方中继**。中继宕机时依赖中继的访问会中断；恢复步骤及备份边界见 `web-remote.md` 蜂窝一节。
- 共享节点 dev-mini（Rockmount）与本 tailnet 没有共同可用的中继，直连失效时维护通道会断。不要尝试在 `derpMap` 里给官方区域加 `Avoid`：管理台只接受 900–999 的自定义区域号，保存会被拒（2026-12-12 实测，见 `web-remote.md` 蜂窝一节）。策略文件修改前的全文备份在外置硬盘 `proma 自建中继/policy-backups/`。
- 需要恢复直连（例如更换 Tailscale 端口导致规则失效、或中继长期不可用）：执行 `docs/personal/web-remote.md`“蜂窝网络”一节的回退命令，删除 pf 规则即可，不影响应用与数据。

## 6. 从源码重建已知可用版本

```bash
cd ~/Documents/proma-personal
git fetch origin
git log --oneline origin/personal -15          # 找到出问题的同步合并提交（merge: sync upstream vX.Y.Z）
git switch -c recover/$(date +%Y%m%d) <上一个可用提交>
export PATH="$HOME/.bun/bin:$PATH"
bun install
bun run typecheck
bun test                                     # 对照 PERSONAL.md 记录的基线失败数，不得新增
# 先在仓库目录打包（macOS arm64 目录包；用本机自签名证书 "Proma Personal Code Signing" 签名，不需要 Apple Developer 证书）：
# 该证书只存在于本机登录钥匙串，不含公证；证书缺失时脚本报错退出（可临时设 PROMA_PERSONAL_SIGN_IDENTITY 指定其他身份）。
bash scripts/personal/package-personal.sh
# 安装前核对新包的 personal-build.json；安装脚本会自动备份数据并校验：
bash scripts/personal/install-update.sh "apps/electron/out/mac-arm64/Proma.app"
# 仅在 /tmp 的假应用目录与临时数据目录演练；绝不对正式目录做 dry-run 以外测试：
bash scripts/personal/install-update.sh /tmp/fake/Proma.app --apps-dir /tmp/apps --data-dir /tmp/promadata --backup-root /tmp/promabackups --dry-run
# 完整性校验可接收目录或 zip；proma-backup preset 排除 .DS_Store、*.lock、__MACOSX：
python3 scripts/personal/verify-backup.py "$HOME/.proma" "/path/to/backup.zip" --preset proma-backup
# 需要对比更新前后时，health-snapshot 是只读数据输入；快照文件可放入独立备份目录：
python3 scripts/personal/health-snapshot.py "$HOME/.proma" --output /tmp/health-snapshot-before.json
python3 scripts/personal/health-snapshot.py --compare /tmp/health-snapshot-before.json /tmp/health-snapshot-after.json
```

- 不要在 `personal` 分支上 `reset --hard` 或强推；在 `recover/*` 分支修复，验证通过后请用户确认再合并。
- `scripts/personal/package-personal.sh` 负责安装依赖、typecheck、基线测试、全部 Electron 构建及 arm64 目录包；产物仅写入仓库 `apps/electron/out/`，不启动、不安装。
- `scripts/personal/install-update.sh NEW_APP` 默认安装到 `/Applications/Proma.app` 并备份 `~/.proma`；安装时先复制到同卷 `.Proma.installing-*`，再原子改名，并用 EXIT/ERR/INT/TERM 恢复原应用。只可在 `/tmp` 用 `--test-mode --apps-dir --data-dir --backup-root` 演练。`--dry-run` 不写数据；`--simulate-health-failure` 与 `--simulate-copy-failure` 可分别演练健康失败回滚和 staging 复制中断；`--simulate-draft-cleanup` 与 `--simulate-unbacked-session-removal` 仅供 `/tmp` 的 `--test-mode` 演练草稿清理通过及未备份删除回滚。健康快照只在 `--allow-draft-cleanup-dir <DATA_DIR>/backups --since <启动前Unix时间戳>` 同时启用时接受符合规则的删除；不启用时仍要求快照完全一致。新版失败时会在停止本次跟踪的新版 PID/子进程后保留 `Proma.failed-*.app`（仍留在 `/Applications`）；脚本不自动还原数据或移动官方更新缓存。默认健康观察 60 秒，更新前后快照写在时间戳备份目录的外层，不污染 `proma/` 副本。上一版应用（2026-09-27 起）保存在 `--backup-root` 下的 `previous/Proma.app`（默认即 `~/.proma-switch-backups/previous/Proma.app`，可用 `--previous-dir` 覆盖），不再放进 `/Applications`；替换已存在的上一版时先移入 `$HOME/.Trash`（可自行清空，重名加时间戳后缀，绝不覆盖）；旧版脚本留在 `/Applications/Proma.previous.app` 的上一版会在下次安装开始前自动迁移到新位置。
- `python3 scripts/personal/verify-backup.py SRC BACKUP` 对比目录或 zip 的文件内容、大小、SHA-256、符号链接目标和权限；可多次传 `--exclude GLOB`。
- 修复后在 `docs/personal/changelog.md` 末尾追加 `## YYYY-MM-DD: 故障回退记录`（原因、操作、结果）。

---

## 7. 常见原因速查

| 原因 | 表现 | 处理 |
|---|---|---|
| 上游数据格式升级（如 `CONFIG_VERSION`、`PLANNING_SCHEMA_VERSION`） | 旧版打开新数据报错 | 用新版打开；必须回退时连数据一起回退到更新前备份 |
| Pi 运行时升级（`@earendil-works/pi-*`）不兼容 | Agent 运行报错、工具调用失败 | 回退应用；在仓库中检查 `patches/` 是否应用、`bun install` 是否完整 |
| web preload 缺失 | 手机空白 | `build:web-preload` |
| 渠道登录过期（如 ChatGPT OAuth） | 对话报“登录已失效” | 在个人版设置中重新登录，不需要回退 |
| 官方 Proma 被打开并自动更新 | `~/.proma` 数据版本高于个人版 | 先同步个人版到该官方版本再打开；不要让官方版继续运行 |
