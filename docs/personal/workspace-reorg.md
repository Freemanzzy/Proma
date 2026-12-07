# 离线批量整理工作区

## 用途与边界

用一个版本化 JSON 计划批量创建/改名工作区、迁移会话及委派子会话、调整定时任务归属、移动托管文件。入口为 `scripts/personal/workspace-reorg.ts`，核心实现为 `personal-workspace-reorg.ts`；不接入 IPC，不改变应用启动流程，不需要重新打包应用。

**默认是只读 dry-run。只有外部维护者在用户审核计划、明确同意、退出 Proma 后才可执行 `--apply`。** 不要从正在运行的 Proma 内执行真实数据迁移。数据安全与维护权限仍以 [maintenance.md](./maintenance.md) 为准。

工具不是多文件事务，也不替代完整备份。应用以及会写同一数据目录的 LaunchAgent、Bot、其他维护脚本必须在整个 apply 期间保持停止或不写入；工具不结束、暂停或重启任何进程。它会检测 Proma/Electron 主进程、数据目录内的单实例锁，并使用独占 `.workspace-reorg.lock` 阻止两个迁移工具同时执行。解析索引和建立并发校验快照共用同一次读取的原文，避免“旧对象搭配新快照”的覆盖窗口；预检结束、备份前和每一步前再次检查索引内容，执行中也重复检查进程。发现已发生的外部索引变化即停止；比较与原子替换之间仍有竞争窗口，因此不能把检测当作允许并发写入的保证。

## 计划格式（version 1）

```json
{
  "version": 1,
  "workspaces": [
    { "slug": "proma-personal", "name": "Proma 个人版" },
    { "slug": "moonsay", "name": "Moonsay" }
  ],
  "renameWorkspaces": [
    { "slug": "workspace-1782317260582", "name": "Noirchauffeur" }
  ],
  "sessions": [
    { "id": "12345678-abcd-4321-8765-123456789abc", "to": "proma-personal" }
  ],
  "automations": [
    { "id": "abcdef12-abcd-4321-8765-123456789abc", "to": "moonsay" }
  ],
  "files": [
    {
      "from": "default/workspace-files/reddit-nurture",
      "to": "moonsay/workspace-files/reddit-nurture"
    }
  ],
  "removeEmptyDirs": ["default/workspace-files/data"]
}
```

示例 ID、目录和待改名工作区均为占位值。先根据实际清单修订，不能直接对真实数据执行此示例。

| 字段 | 校验与语义 |
| --- | --- |
| `version` | 必须是数字 `1`。 |
| `workspaces` | 可选数组；每项严格只有 `slug`、`name` 两个非空字符串。`slug` 是计划内别名，仅允许小写字母、数字和单个连字符分隔。已有同 slug 时复用；否则按 name 复用；都没有才创建。 |
| `renameWorkspaces` | 可选数组；每项严格只有 `slug`、`name`。只改显示名与 `updatedAt`，不改 ID、slug 或目录。不能对同一工作区多次改名，也不能把本计划新建的工作区再改名；新工作区直接填写最终 name。 |
| `sessions` | 可选数组；每项严格只有 `id`、`to`。会话完整 ID 或至少 8 字符的唯一前缀；歧义或不存在使整个计划失败。完整 ID 优先。 |
| `automations` | 同上，ID 来自定时任务索引；`to` 指向目标工作区。 |
| `files` | 可选数组；每项严格只有 `from`、`to`，相对于 `<config-dir>/agent-workspaces/`。首段可用实际 slug 或工作区别名；实际执行日志使用解析后的真实 slug。不能操作整个工作区或索引中的会话工作台。 |
| `removeEmptyDirs` | 可选字符串数组，同样相对于工作区根。只处理空目录或仅含普通 `.DS_Store` 的目录；非空目录提示并跳过，不递归删除。父子目录都要清理时，先列子目录。 |

所有对象拒绝未知字段；所有字符串拒绝空值、控制字符及首尾空白。工作区引用 `to` 可使用 ID、唯一 slug、唯一显示名或声明的别名；歧义会失败。改名后的显示名可以作为本计划后续 `to` 引用。

### 为什么计划 slug 不一定等于实际 slug

上游 `createAgentWorkspace` **不接受指定 slug**，只根据名称生成：转小写、非 ASCII 字符替换为连字符，纯非 ASCII 名称回退为 `workspace-<timestamp>`，重复时加数字后缀，Windows 保留名加前缀。因此示例中的 `Proma 个人版` 通常生成实际 slug `proma`，而不是 `proma-personal`。

工具沿用上述语义，打印 `计划别名 → 实际 slug`，并把 ID/slug 对照写入结果 JSON。同一计划的 `to` 和 `files` 首段仍可使用声明别名。重跑同一计划时复用工作区和历史日志映射，不重复创建。

上游创建函数仅创建工作区目录并复制默认 Skills；**不会立即生成 AGENTS.md、memory/MEMORY.md、workspace-files 或 MCP 配置**，这些由应用按需创建。本工具保持此行为，不主动编写指令/记忆文件；共享 Skills 双目录均存在时不复制本地 Skills。非共享模式即使模板为空，也与上游 getter 一样创建空的 `default-skills/` 缓存和工作区 `skills/`；有模板时复制默认 Skills，跳过上游已退役 Skill 与 `.git`、`node_modules` 等构建目录。模板含符号链接或与中断后已有文件内容冲突时拒绝，而不覆盖。

## 预览与执行

在仓库根目录执行，Bun 与依赖须已安装：

```bash
# 可以在 Proma 仍运行时做只读预览；不会创建目录或恢复索引 .tmp/.bak。
bun scripts/personal/workspace-reorg.ts --plan /path/to/plan.json

# 对隔离的数据副本预演；默认仍不写入。
bun scripts/personal/workspace-reorg.ts --plan /path/to/plan.json --config-dir /tmp/reorg-fixture

# 用户审核后，退出 Proma 并确保其他写者不写入，由外部维护者执行。
bun scripts/personal/workspace-reorg.ts --plan /path/to/plan.json --apply
```

`--dry-run` 可显式指定，与 `--apply` 互斥。`--config-dir` 默认 `~/.proma`，不会受 `PROMA_DEV_DATA_DIR_NAME` 改写。`--skip-running-check` **仅供临时测试副本**，真实 `~/.proma` 禁用；即使使用此参数，单实例锁和迁移独占锁仍会检查。不能用它规避用户退出应用的要求。

执行前必须完整校验所有计划项；任何不存在/歧义 ID、未知目标工作区、分配冲突、非法路径或覆盖冲突都会在备份和任何写入之前拒绝。索引必须已经由当前应用正常升级：工作区和会话索引至少为 v2，定时任务索引至少为 v3。损坏或旧版本索引不自动修复，不借用 `.tmp/.bak` 隐式恢复。

文件移动只用同卷 rename；检查真实路径和最近已存在父目录，拒绝计划路径中的 `..`、绝对路径、跨卷和路径重叠。**被移动根本身、根的全部父级（直到 agent-workspaces 根）、目标及其父级仍不得是符号链接**，包括悬挂链接；此限制不因允许内部链接而放宽。

目录树内部的符号链接作为目录项随 rename 移动，扫描只用 lstat/readlink，不跟随链接目录，也不读取绝对链接目标。内部绝对链接允许，原始链接文本保持不变（包括原本悬挂的绝对链接）；维护者应确认其绝对目标在迁移后仍适用。内部相对链接只有解析全程留在被移动树内才允许；逐组件检查 `..` 和相对链接链，离开后再进入、经绝对链接解析、循环或过深链均拒绝，并仅报告链接路径和原因、不打印目标。树内悬挂相对链接仍保持树内相对语义，不因缺少目标而解引用到树外。默认 Skills **复制**仍拒绝模板内部链接，不适用 rename 的放宽策略。

预检将操作树内链接数量汇总为一条 warning，CLI dry-run 会显示，apply 的 result.json 同样保留；全计划最多展示 3 个工作区根相对的链接路径示例，绝不打印链接目标。允许内部链接不会扩大 rename 的目的路径：目标仍由经过 realpath 检查、无链接的父目录决定；重叠检查仍以移动根和目的根为准，不沿内部链接建立额外移动路径。

计划内重叠检测保守地按 Unicode NFC + 小写比较，因此大小写敏感卷上仅大小写不同的两项目标也拒绝。默认 Skills 初始化的文件/目录同样纳入源和目标的计划冲突检查，不能等创建后再发现覆盖冲突；同一计划不支持先生成模板再把该模板路径作为 `files.from` 移出。会话工作台的文件操作保护也使用上述归一化比较，不能用大小写变体绕过。目标存在且源也存在时，不覆盖、不合并；源不存在而目标存在时，普通 `files` 项视为已完成。会话工作台的源和已有恢复目标必须为目录；同类恢复还必须有同一计划的匹配迁移日志，否则拒绝接管已有目标。

## 会话、定时任务与飞书的处理

- 会话迁移沿用上游 `collectSessionTreeIds`：根会话与带 `sourceDelegationId` 的委派子会话一起移动；普通 fork/仅带 parent/root 的会话不自动跟随。树内重复分配到不同工作区使全计划失败。
- 移动工作台目录，更新工作区与 `updatedAt`，清理 `sdkSessionId`、`piSessionFile`、`piEntryBindings`、`activeWorktree`、`confinedOrigin`。全局 `agent-sessions/<id>.jsonl` 保持原位；不读取或改写聊天正文。已经处于目标工作区的会话不重复改时间或清字段。
- 上游迁移函数会删除已有目标目录，并且 manager 读取可能自动升级索引；本工具不直接调用这些函数，以避免隐式写入及覆盖数据。最小移植用独立 Bun 子进程在相同临时 fixture 上与上游逐字段、逐目录对照，安全差异是拒绝覆盖和拒绝跨卷。
- 显式迁移定时任务时，一并迁移所有 `sourceAutomationId` 匹配的历史会话，以及仍存在的 `runHistory[].sessionId` / `lastSessionId` 引用及其委派树。若历史引用指向另一个任务的会话，拒绝。`sourceSessionId` 是模板来源，不自动迁移。
- 定时任务只改 `workspaceId`、`updatedAt`，原样保留 `lastSessionId`、`sessionMode`、索引版本、运行历史、次数、调度时间、启用状态与其他字段。不存在的 lastSessionId 只提示并保留。这样不重做 Pi-only 迁移，不引入 2026-11-29 修复过的“重启清空 lastSessionId”问题。调度器下一次的 reuse/daily 工作区一致性判断仍有效。
- IPC 额外调用的 `feishuBridgeManager.syncWorkspaceForSession` 是**持久化绑定工作区同步，不是无关的 UI 通知**；启动加载绑定不会自动按会话更正 workspaceId。本工具因此离线同步所有匹配会话（含子会话）的 `feishu-bindings.json` 和 `feishu-bindings-*.json` 数组，并额外备份发生变化的文件；保留 chatId、source、模型及其他字段，不发网络请求。无需导入带 Electron/配置依赖的在线 BridgeManager。
- 不修改 Bot 的默认工作区、通知目标或其他平台绑定。受限工作区迁移仍清除 `confinedOrigin`；如果 Bot 默认强制 confined，启动时可能按现有安全规则忽略绑定，需在应用内重新确认绑定，不替它补回授权来源标记。

## 备份、日志和中断恢复

每次 apply 在 `<config-dir>/backups/workspace-reorg-<UTC timestamp>-<random>/` 建立独立 0700 目录：

- `agent-sessions.json`、`agent-workspaces.json`、`automations.json` 的操作前原件（0600）；这三份文件即使本次没有变化也备份。
- 本次需要更改的飞书 binding 原件（0600）。
- `result.json`：计划哈希、别名/真实工作区映射、每步类型、实际相对路径、planned/running/completed/skipped 状态、已备份文件清单和错误。每步先记 running 意图，完成后再记 completed；不包含聊天正文、任务 prompt、binding chatId 或凭据。
- `removed-dir-metadata/<原相对目录>/.DS_Store`：清理空目录时保存的 Finder 元数据。

备份完成后才执行迁移。索引和结果日志统一使用仓库 `writeJsonFileAtomic`，已有完整专项备份，因此不滚动覆盖应用的 `.bak`。持久化临时文件若是符号链接/硬链接等异常类型，提前拒绝。

中途异常会立即停止后续步骤，保留日志和所有备份。**不要启动 Proma 使用半迁移数据。** 先检查日志，再用完全相同的计划重跑；已经到位的会话和文件跳过，部分新建工作区只有在历史日志中存在匹配 ID/slug 且为 running/completed 的已开始创建步骤、Skill 内容一致时继续；仅 `created: true` 的计划声明或 planned 步骤不能授权接管现有目录。工具不擅自接管其他孤立目录。恢复判断累计读取同一计划的历史日志，而非仅看最后一次尝试，避免连续中断丢失更早的 rename 证据。重跑会新建备份，不覆盖上一次备份。

若进程被强制中断，`.workspace-reorg.lock` 可能残留。工具不会自动删除疑似旧锁；维护者先确认工具 PID 与 Proma 均已退出、保留锁文件副本，再经用户确认把锁改名移出，之后才能重跑。日志写盘失败时可能只保留上一条 running 意图，需结合源/目标实际存在情况判断。

## 人工回滚（必须事先征得用户同意）

工具不提供自动回滚开关。以下工作由外部维护者在 Proma 已退出、其他写者不写入时完成：

1. 先备份**当前部分迁移后的状态**，保留原计划、全部执行日志和专项备份。不要删除任何历史备份。
2. 选择正确回滚起点：如果多次重跑，完整回滚应使用第一次执行前的三份 JSON，并合并后续各次日志逆序处理文件操作；最后一次备份只代表最后一次重跑前的部分状态。
3. 按执行日志逆序反向移动 `file` 和 `session` 的工作台目录（将 `to` 移回 `from`）；只做同卷、目标不存在的移动，绝不覆盖。`running` 可能表示 rename 已发生但索引尚未写，或完全未发生；必须先查看源/目标实际情况。已跳过的文件项不要盲目反向移动：它可能在本次执行之前就已到位。
4. 对工具创建的空工作台和已删除空目录，依据日志、原索引和 `.DS_Store` 备份恢复目录。新增工作区目录在用户文件全部移回后，改名留存在恢复归档位置，**不要递归删除**。
5. 将当前三份索引先改名保留，再用选定备份中的 `agent-sessions.json`、`agent-workspaces.json`、`automations.json` 恢复原位；同步恢复备份过的飞书 binding 文件（同样先保留现有文件）。备份中没有的文件不能凭推测删除。恢复后检查会话/任务 ID 清单及 lastSessionId，避免只还原索引而没有反向移动目录。
6. 所有磁盘位置与索引、飞书绑定一致后才启动 Proma；核对工作区显示、会话正文、工作台文件、定时任务归属和 reuse 指针。

## 验证入口

```bash
bun test apps/electron/src/main/lib/personal-workspace-reorg.test.ts
bun run typecheck
env -u PROMA_DEV_DATA_DIR_NAME bun test
```

测试全部使用临时目录，包含 CLI 的隔离 apply 与真实上游函数对照；不会对真实 `~/.proma` 执行 apply。macOS/Electron 是当前验证环境，不支持把无法检测进程的平台当作“应用未运行”。
