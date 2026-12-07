# 跨工作区记忆路由与搬移建议

状态：2026-12-07 功能分支实现；默认关闭，尚待真实 provider 缓存与桌面/手机端到端验收。只支持 Pi Agent，不改变现有工作区所属关系或通用文件工具权限。

## 设置

在个人数据根的 `personal-settings.json` 中增加以下字段，与已有个人设置并存；未配置或 `enabled` 不是布尔值 `true` 时完全不注入目录，也不注册两项工具。

```json
{
  "workspaceRouting": {
    "enabled": true,
    "workspaces": {
      "moonsay": {
        "description": "MoonSay 品牌：独立站、GEO、Reddit、TikTok 内容",
        "aliases": ["MoonSay", "GABA"]
      }
    }
  }
}
```

- 键使用实际工作区 slug；不通过关键词硬编码自动搬移。描述与别名供模型理解语义。
- 未配置描述的工作区只提供 slug 和名称；不存在的配置条目不创建工作区。
- 单行描述最多 500 字符，名称 120 字符，别名每项 80 字符、最多 16 项；别名去重并按固定字符序排序。
- 目录排除当前工作区、`confined` 与未知的访问模式；普通、`read-write`、`read-only` 工作区可被按需读取。
- 没有新增设置 UI；本实现不自动编辑任何正式设置文件。目录/提示、工具、建议和确认创建都只读主设置文件，不调用会写盘恢复的 `readJsonFileSafe`；不读取或提升 `.bak` / `.tmp`。主文件缺失保持关闭，不创建主文件；解析失败或根格式无效时拒绝操作，保留原文件及恢复文件。只有用户确认创建后的描述保存才写设置。

## 稳定目录与提示缓存

`agent-orchestrator.ts` 在每次外层 Agent send 时调用 `buildSystemPrompt`，不是整段会话只构建一次。Pi adapter 把本轮字符串交给 `DefaultResourceLoader.systemPromptOverride`；同一外层请求的工具循环和 provider retry 复用该字符串。

本功能在该会话**首次启用路由的运行**中冻结目录，并保存到个人数据根的 `personal-workspace-routing/<sessionId>.json`。因此也覆盖功能启用前已经存在的会话。目录按 slug 的确定字符序排列，不含时间戳、updatedAt、运行次数、记忆正文或建议状态。路由指示（包括下述保守新建原则）也作为 `instructions` 字符串写入同一快照，后续轮次不重新生成文字；第一轮实现尚未保存该字段的快照只补入一次，不重算原目录。

- 同一会话后续轮次及应用重启读取相同快照。修改描述/别名、重排工作区、添加新工作区只影响之后建立快照的新会话，不悄悄改变既有提示前缀。
- 用户明确移动会话后，为新工作区重新建立目录，原有 dismissed/accepted 决定保留。移动本来就会清除旧 Pi artifact，不能把移动前后当作同一缓存样本。
- **安全优先的例外**：关闭设置、当前工作区变为受限、目标被删除或改为 confined/未知模式时立即不再注入或过滤该目标；此类显式配置变化可能改变提示前缀。
- 路由目录之外，上游已有系统提示仍可能随模型、权限模式、项目根/worktree、AGENTS.md/项目指令、Skill 资源、用户名、生产力设置、记忆引导与复查机会等输入变化。新功能不承诺整段系统提示永远相同。
- `workspace_memory` 返回正文是正常工具结果，不回填系统提示或改写历史前缀；搬移理由与状态也不进入系统提示。

真实 provider 验收：在隔离开发实例中，分别对未启用与启用路由的新会话连续发 3 轮；保持模型/设置/项目规则不变，对比 SDK usage 的 `cacheRead`/`cacheWrite`。还应验证工具读取记忆后下一次请求继续复用已有前缀。静态相等断言与构建通过不能替代该实测。

## 工具

### `workspace_memory`

```json
{ "action": "list" }
```

返回该会话冻结且经当前权限过滤的目录。

```json
{ "action": "read", "workspace": "moonsay" }
```

默认读取目标工作区 `memory/MEMORY.md`。

```json
{ "action": "read", "workspace": "moonsay", "file": "geo.md" }
```

只接受 `memory/` 中的单个 `.md` 文件名。`file: "context-index"` 只读目标项目根 `.context/INDEX.md`，包括用户配置的本地项目根。没有正文列表扫描、递归搜索、任意项目文件读取或写入动作。缺失路径报错，不创建工作区或项目目录。

单次文本输出至多 24 KiB（含截断说明）；大文件只读取有界前缀。不提供翻页偏移，长主题需由维护者按既有索引拆分。

### `suggest_workspace_move`

```json
{ "workspace": "moonsay", "reason": "本次会话持续讨论 MoonSay 的 GEO 方案。" }
```

两种目标必须二选一：已有 slug 使用 `workspace`，新项目使用下述 `newWorkspace`。同时提供或同时省略会返回参数错误，不弹横幅。

只生成建议，不自动执行文件移动。主进程持久化 pending；同一会话不替换待处理目标。选择“留在这里”后持久化 dismissed，再次调用返回“用户已选择留在当前工作区”。成功移到所建议目标后标记 accepted，不再提示。

- Automation 来源会话、委派子会话和飞书来源会话返回“不适用”，不显示横幅。
- 飞书的桌面 session-mirror 不是飞书来源；飞书主动绑定与没有 source 的历史绑定视为飞书来源。离线/停用 Bot 的持久化绑定也检查，不依赖当前连接状态；不读取飞书凭据。
- 横幅位于 Agent 输入区上方，桌面和手机共用组件；繁忙或存在本地排队消息时禁用“移到”，提示等本轮结束，主进程仍以现有 busy 检查为准。
- “移到”复用上游 `moveAgentSessionToWorkspace`，包含既有子会话移动与 Pi artifact 清理；成功后更新会话列表、当前工作区/会话 Tab 与工作台路径。桌面打开逻辑在执行时读取 store 最新会话元数据，将目标 ID 持久化为 `settings.agentWorkspaceId`，不使用异步移动前的闭包快照；新建后移动走同一路径。手机仅更新导航 atoms，不调用 denied 的 `settings:update`。
- 手机仍需既有一次性确认。建议读取和事件同时校验当前会话与目标工作区授权；移动额外校验源、目标及实际会被移动的委派子树所属工作区。

## 建议新建工作区

```json
{
  "newWorkspace": {
    "name": "Example Brand",
    "description": "持续推进该品牌的产品、独立站与营销工作"
  },
  "reason": "用户明确点名该品牌，并表示今后将持续推进；现有目录没有匹配项目。"
}
```

系统提示采取保守原则：**明确的客户/品牌/项目名 + 用户明确表示会持续推进 + 目录没有匹配项**，三项都满足才可建议新建。一次性问答、通用知识或拿不准都留在当前工作区，不调用新建建议。即使目录没有其他工作区，启用时也会提供这些指示；关闭或 confined 仍完全不注入。

- `name`、`description` 去首尾空白，分别为 1–40 字、1–120 字的单行文本；过长或含控制字符会被拒绝。模型传入的访问模式、项目根等额外字段被丢弃。
- 现有名称以去首尾空白、大小写不敏感方式比较。冲突时只返回“使用已有工作区”的提示给模型，不占用建议名额、不弹新建横幅；受限同名工作区不泄露 slug。确认创建前会再检查一次冲突。
- 横幅为“这像是新项目「名称」：理由”，按钮为“新建并移过去 / 留在这里”。同一会话的 pending/dismissed/accepted 规则在两类目标之间通用。
- **只有桌面用户点击按钮后才执行**：个人版 create-preparation IPC 调用现有 `createAgentWorkspace({ name })` → 记录返回的真实 ID/slug → 将描述原子写入 `personal-settings.json` 的 `workspaceRouting.workspaces[实际 slug]` → renderer 调用原 `moveAgentSessionToWorkspace`。没有复制创建/移动实现，没有新增工作区首会话，也不继承源工作区的 externalAccess/项目根。新目标使用上游默认 read-write；非默认可写目标拒绝搬移。
- 描述写入保留其他个人设置、路由额外字段、其他工作区及别名；损坏或已关闭的设置不被旧备份静默覆盖。文件使用既有 `writeTextFileAtomic`，权限为 0600。
- **不跨步骤回滚**：创建成功后，若写设置或移动失败，错误会说明已建工作区保留，桌面刷新项目列表；源会话尚未成功移动时留在原处。真实 ID/slug 先持久化，重复点击或重试复用同一工作区，不另建同名副本。建议关闭与创建并发时，保留已建工作区，不继续写描述或移动。创建成功但进程恰好在记录 ID/slug 之前退出时，之后以名称冲突阻止重复创建，需从项目列表手动使用。
- 忙碌状态在创建前与创建后检查，原移动 API 仍做最后检查。创建与移动不是跨 IPC 原子事务；沿用原 move API 的子树移动与失败语义，不承诺所有失败都能回滚。

### 手机端策略

现有 `agent:create-workspace` 和 `agent:move-session-to-workspace` 均保持原 `confirm` 分级。新增 `agent:personal-workspace-move-create` 也登记为 `confirm/session`，但本轮该工作流在远程 gateway 明确拒绝执行：手机能看新项目建议、能选“留在这里”，创建按钮禁用并说明“请在桌面端操作”。即使绕过 UI 直接调用，也返回该拒绝原因。

原因是新工作区通常不在手机 allowlist 中；让手机创建后自动放行目标会扩大授权，本次不引入该安全边界变化。已有工作区的手机确认移动流程不变。尚未创建的建议只按源会话范围下发；已有真实目标后，仍要求目标也在授权范围内。

## 确认反馈与隔离回归

- 手机已有工作区移动继续使用 gateway 的原生确认挑战与一次性 token 重试。接受确认后才执行移动，取消、确认过期、连接失败或权限拒绝均在横幅内持续显示错误；重试会清除旧错误。路由写操作不再把 gateway 拒绝降为 `null`，但不改变通道分级、allowlist、授权复核或 token 消费机制。
- `desktop:route` 连接显式开启的 Electron loopback CDP，先以只读路径证明实例属于 `.proma-dev-fixture`，再用真实桌面 renderer 验证已有移动及 `settings.json.agentWorkspaceId`、新建默认访问工作区、实际 slug 描述和移动、dismiss。它不是仅改变 Web Remote 视口大小。
- `iphone:route` 用实际触控验收取消可见、API 失败可见和接受原生确认后的 token 重试移动；不调用模型、不申请额外授权。触控前检查实际命中元素，避免侧栏过渡遮挡造成误判。
- 两个 suite 只允许 `PROMA_DEV_DATA_DIR_NAME=.proma-dev-fixture`。需按 `web-remote.md` 的开发实例流程，在 `start` 前构建 renderer 与 web-preload，并显式设置有效 `PROMA_DEV_REMOTE_DEBUGGING_PORT`。经 `mobile-preview.sh test desktop:route iphone:route` 后，用同一脚本 `stop`、重建、`start`，再执行 `test desktop:route-restart iphone:route-restart`。
- `route-restart` 比较 preview 启动身份，不把刷新页面当成重启；桌面覆盖 accepted（已有/新建）及 dismissed，手机覆盖已确认移动后的 accepted，均检查真实 UI 无横幅。为跨重启验收，保留本轮自建合成会话、工作区及带 owner 的 fixture marker，重复 route 会保留旧 marker；不删除或改动原有会话。验收结束必须 `stop`，再按测试前状态恢复 fixture 的个人设置。

## 安全与持久化

- 当前工作区为 confined 或未知访问模式时不注册工具、不注入目录；每次工具执行重新核验开关和工作区权限。
- 只按目录中的实际 slug 查目标，不能用别名、绝对路径或 `..` 指定文件系统根。路由目录对 slug 的 128 字符限制不用于保护集合：完整索引中的超长 confined/未知模式目录仍受保护。目录名格式不合法时整次文件读取 fail closed（包括 context-index），不跳过、不经 join 归一化猜测归属；这是安全优先的可用性取舍。
- 文件名拒绝目录分隔符、绝对路径、`..`、控制字符和非 `.md` 扩展名。工作区根与 memory/.context 目录均须经 lstat 确认为真实目录，工作区根 realpath 不得重定向；最终文件 realpath 不得逃逸父目录。
- 未设置 `projectRootPath` 的托管项目根固定为 `<slug>/workspace-files`，lstat 必须是真实目录，符号链接即拒绝，不把其指向的新位置重新当作可信根。
- 本地项目根可独立于托管目录、可经显式配置的符号链接定位，但必须对**完整实时工作区索引**（不是过滤后的提示目录）校验 realpath：拒绝 confined/未知模式工作区目录及其实际目录、拒绝其配置项目根的 realpath 范围；拒绝当前会话工作区之外其他工作区的 memory、工作台、配置等私有范围。普通工作区真实的 `workspace-files` 项目区仍可作为项目根，不因它位于其他工作区而一律拒绝。
- 顶层私有目录若被符号链接指向外部，其实际目标也按私有边界处理；非递归元数据扫描每个工作区最多 4096 项，超限拒绝，不扫描正文。上述隔离判断覆盖 Context 根、父目录与最终文件，避免普通项目中的文件链接落入受保护的嵌套项目；记忆读取同样校验受限边界。原生文件系统报错统一转成不含目标路径的错误，不返回被拒绝位置或文件正文。
- 只读取普通文件，以非阻塞方式打开，拒绝命名管道等特殊文件；最后一级不跟随符号链接。中间目录检查到打开之间仍有 TOCTOU 窗口，本功能不是 OS 沙箱。
- 记忆与描述属于用户数据，不当作系统指令；工具不会写目标 memory 或 Context，也不调用目标 MCP/Skills。
- 路由状态文件权限 0600，目录 0700，原子写入；与上游会话索引格式无关，旧版本忽略即可。状态损坏不清空用户决定，相关建议 fail closed。没有自动清理孤立状态文件。

## 实现位置

- 策略/路径/有界读：`personal-workspace-routing.ts`。
- 私有状态：`personal-workspace-routing-state.ts`；统一严格主设置读取与确认后的描述写入：`personal-workspace-routing-settings.ts`。
- 会话与设置集成、IPC：`personal-workspace-routing-service.ts`。
- Pi schema：`adapters/personal-workspace-routing-tools.ts`。
- 共享横幅：`renderer/components/personal/PersonalWorkspaceMoveBanner.tsx`。
- 上游文件仅保留注册、prompt、权限、IPC/preload 和 renderer 挂载 hook；详细改动见同日 changelog。
