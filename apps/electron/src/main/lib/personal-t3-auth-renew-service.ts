import { closeSync, fstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { openRegularFileSync } from './personal-safe-file-read'
import { writeTextFileAtomic } from './safe-file'
import { getAgentWorkspaceBySlug, getWorkspaceMcpConfig } from './agent-workspace-manager'
import { readPersonalT3OAuthCredential, replacePersonalT3OAuthCredential } from './mcp-oauth-service'
import { createT3AuthRenewal, normalizeT3McpUrl, T3_AUTH_CHECK_INTERVAL } from './personal-t3-auth-renew'
import { isNormalT3McpEntry, readT3AuthAutoRenewEnabled, readT3StopSettings, t3McpUrl } from './personal-t3-stop-sync-service'
import { recordPersonalInfo } from './personal-log-writer'

let disposed = false
let timer: ReturnType<typeof setInterval> | undefined
function targetUrl(): string | undefined {
  const workspace = getAgentWorkspaceBySlug('default')
  if (!workspace || (workspace.externalAccess !== undefined && workspace.externalAccess !== 'read-write')) return undefined
  const entry = getWorkspaceMcpConfig('default').servers.t3
  // No renewal for arbitrary loopback services, custom aliases or changed URL bindings.
  if (!isNormalT3McpEntry(entry) || entry?.oauth?.provider !== 't3' || new URL(entry.url!).origin !== new URL(t3McpUrl()).origin) return undefined
  // 与 mcp-oauth-service 的凭据绑定一致（new URL().toString()），否则非规范写法会导致保存恒失败。
  return normalizeT3McpUrl(entry.url!)
}
const controller = createT3AuthRenewal({
  enabled: () => !disposed && readT3AuthAutoRenewEnabled(),
  credential: () => { const url = targetUrl(); return url ? readPersonalT3OAuthCredential(url) : undefined },
  save: (previous, next) => targetUrl() === previous.serverUrl && replacePersonalT3OAuthCredential(previous, next),
  warn: message => console.warn(`[T3 授权] ${message}`),
  info: message => recordPersonalInfo('T3 授权', message),
  warningState: {
    load() {
      let fd: number | undefined
      try {
        fd = openRegularFileSync(join(getConfigDir(), 'personal-t3-auth-renew-warnings.json'))
        if (fstatSync(fd).size > 4096) return undefined
        return JSON.parse(readFileSync(fd, 'utf8'))
      } finally { if (fd !== undefined) closeSync(fd) }
    },
    save: times => writeTextFileAtomic(join(getConfigDir(), 'personal-t3-auth-renew-warnings.json'), JSON.stringify(times)),
  },
})
export function startPersonalT3AuthRenewal(): void {
  if (timer || disposed) return
  void controller.renew().catch(() => { /* Diagnostics are sanitized inside the controller. */ })
  timer = setInterval(() => { void controller.renew().catch(() => {}) }, T3_AUTH_CHECK_INTERVAL)
  timer.unref?.()
}
export function stopPersonalT3AuthRenewal(): void {
  disposed = true
  if (timer) clearInterval(timer)
  timer = undefined
}
export async function renewPersonalT3AuthForStop(): Promise<boolean> {
  const settings = readT3StopSettings()
  if (settings.workspace !== 'default' || settings.server !== 't3') return false
  return controller.renew(true)
}
export function personalT3AuthNeedsManualAuthorization(): boolean {
  const settings = readT3StopSettings()
  return settings.workspace === 'default' && settings.server === 't3' && controller.needsManualAuthorization()
}
