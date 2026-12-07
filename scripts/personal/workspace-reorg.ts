#!/usr/bin/env bun
/** Offline maintenance CLI. Default is a read-only preview, never apply on import. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runWorkspaceReorg, WorkspaceReorgExecutionError } from '../../apps/electron/src/main/lib/personal-workspace-reorg'

const HELP = `用法: bun scripts/personal/workspace-reorg.ts --plan <plan.json> [选项]

默认仅 dry-run。先审核预览并退出 Proma，再在用户确认后使用 --apply。
  --plan <file>            版本 1 的计划 JSON
  --config-dir <dir>       数据目录（默认 ~/.proma）
  --dry-run               只读预览（默认）
  --apply                 备份后执行；运行中的 Proma / Electron 会阻止执行
  --skip-running-check    仅供临时测试目录使用；真实 ~/.proma 禁用
  --help                  显示帮助

操作步骤、备份和人工回滚: docs/personal/workspace-reorg.md`

export function workspaceReorgCli(args: string[]): number {
  try {
    if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return 0 }
    let planFile: string | undefined
    let configDir: string | undefined
    let apply = false
    let dryRun = false
    let skipRunningCheck = false
    const seen = new Set<string>()
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]!
      if (seen.has(flag)) throw new Error(`重复参数: ${flag}`)
      seen.add(flag)
      if (flag === '--plan' || flag === '--config-dir') {
        const value = args[++i]
        if (!value || value.startsWith('--')) throw new Error(`${flag} 缺少值`)
        if (flag === '--plan') planFile = value
        else configDir = value
      } else if (flag === '--apply') apply = true
      else if (flag === '--dry-run') dryRun = true
      else if (flag === '--skip-running-check') skipRunningCheck = true
      else throw new Error(`未知参数: ${flag}`)
    }
    if (!planFile) throw new Error('需要 --plan <plan.json>')
    if (apply && dryRun) throw new Error('--apply 与 --dry-run 不能同时使用')
    let plan: unknown
    try { plan = JSON.parse(readFileSync(resolve(planFile), 'utf8')) }
    catch { throw new Error('计划文件不可读或不是有效 JSON（不输出原文）') }
    const result = runWorkspaceReorg(plan, { configDir, apply, skipRunningCheck, print: line => console.log(line) })
    console.log(`${apply ? 'APPLY' : 'DRY-RUN'} ${result.status}: ${result.steps.length} 步；${result.warnings.length} 条提示`)
    for (const warning of result.warnings) console.warn(`提示: ${warning}`)
    return 0
  } catch (error) {
    console.error(`拒绝或中止: ${error instanceof Error ? error.message : '未知错误'}`)
    if (error instanceof WorkspaceReorgExecutionError) {
      if (error.result.backupDir) console.error(`备份/日志: ${error.result.backupDir}`)
      console.error(`已完成 ${error.result.steps.filter(step => step.status === 'completed').length} 步；停止后续操作。请保留原计划重跑，或按日志人工回滚。`)
    }
    return 1
  }
}

if (import.meta.main) process.exitCode = workspaceReorgCli(process.argv.slice(2))
