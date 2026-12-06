# 协作子 Agent 自动唤醒

个人版默认在协作子 Agent 结束后自动向父会话发起一轮，让父 Agent 读取结果并继续原任务。完成、失败、取消状态都会触发；唤醒消息列出标题、状态和 `delegationId`，并要求用 `get_delegation_results` 读取终态结果。

## 关闭开关

在当前数据目录的 `personal-settings.json` 设置：

```json
{
  "delegationAutoWake": false
}
```

开发实例读取 `~/.proma-dev/personal-settings.json`，正式版读取 `~/.proma/personal-settings.json`。缺少配置、读取失败或未设置该字段时默认开启。设置为 `false` 后，后续新结束的委派不再自动唤醒；无需重启应用。

## 防重复与调度

父会话通过 `wait_for_delegations` 或 `get_delegation_results` 取回终态结果后，该委派被标记为已消费，不再触发自动唤醒。父会话被用户停止、已归档或不存在时跳过；忙碌时会等到空闲再检查。相同父会话 30 秒内结束的子任务会合并为一轮，每小时最多自动唤醒 10 次。跳过和触发原因可在 main.log 的 `[子任务唤醒]` 记录中查看；开发实例会输出到开发进程日志。

## 跨渠道委派

先调用 `list_available_agent_models` 查看 `channels[]` 中的已启用渠道与模型（Proma 官方渠道不列入）。`delegate_agent` 或 `delegate_agents.items[]` 可按需传入 `channelId` 与 `modelId`；省略 `channelId` 时沿用父会话渠道，指定 `channelId` 但省略 `modelId` 时选择该渠道第一个启用模型。显式目标渠道必须启用且不能是 Proma 官方渠道，显式模型必须属于目标渠道并处于启用状态。子会话及其后续 `continue_delegation` 保留子会话自己的渠道/模型；结束后的自动唤醒仍按父会话元数据运行父 Agent。

示例：

```json
{
  "task": "检查独立模块中的接口调用并返回结论",
  "channelId": "从 list_available_agent_models.channels[].channelId 获取",
  "modelId": "从对应 channels[].models[].id 获取"
}
```

自动通知轮次使用 `triggeredBy: 'external'`，而不是 `delegation`：它仍是无人值守自动来源，但不会把父会话误当作受限协作子会话，因此不会丢失父 Agent 的委派、工作区 MCP、视觉中继与规划能力。headless 事件 source 使用 `bridge`，Web Remote 将 `run_completed` 映射为常规“运行已完成”推送；事件仍经主进程现有 headless 路径发往桌面和手机。

## 委派检查点（2026-12-06 起）

主 Agent 在一轮里做了很多事却没委派时，Proma 会提醒它按 Skill `subagent-dispatch` 重新判断一次；只是提醒，是否委派仍由主 Agent 决定。

- 触发：同一个外层请求内，工具调用达到阈值（默认 20 次）、其中至少 1 次 `edit`/`write`，且本轮还没有调用 `delegate_agent`/`delegate_agents`。每轮最多一次，新请求重新计数。
- 方式：在刚完成的那个工具结果文本末尾追加 `【Proma 委派检查点】…`，要求主 Agent 重新判断；若继续自己做，在回复里用一句话说明理由。不改系统提示与历史消息，不影响提示缓存前缀（真实 Pi SDK 会话文件回归验证前缀字节不变）。
- 范围：只对用户直接发起的主会话；协作子会话、定时任务会话、外部受限 / 只读工作区、当前不可用委派工具的会话都不触发。
- 日志：main.log `event=delegation-checkpoint session=<前8位> tools=N edits=M run=<前8位>`；之后同一轮调用了委派工具再记 `event=delegation-checkpoint-followed`。不记录工具参数或内容。
- 设置：`personal-settings.json` 中 `"delegationCheckpoint": { "enabled": true, "toolCalls": 20 }`；缺省或非法值回退默认（开启、20），每个请求开始时读取，无需重启。
- 实现：`personal-delegation-checkpoint.ts`（订阅 Pi `tool_execution_end`，在工具结果消息生成前追加）；上游接入 `agent-orchestrator.ts`、`adapters/pi-agent-adapter.ts`、`adapters/pi-utility-adapter.ts`。
