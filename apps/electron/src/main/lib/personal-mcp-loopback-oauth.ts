/** Personal exception: HTTP OAuth is local-only, never a suffix/DNS based trust decision. */
export function isPersonalOAuthLoopback(value: string): boolean {
  try {
    const url = new URL(value)
    const host = /^https?:\/\/(\[[^\]]+\]|[^:/?#]+)(?::\d+)?(?:[/?#]|$)/i.exec(value)?.[1]?.toLowerCase()
    return !url.username && !url.password && ['127.0.0.1', '[::1]', 'localhost'].includes(host ?? '')
      && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase())
  } catch { return false }
}
export function requirePersonalOAuthUrl(value: string, field: string, serverUrl: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error(`OAuth ${field} 不是有效 URL`) }
  const localServer = isPersonalOAuthLoopback(serverUrl)
  // Once an OAuth flow is local, every endpoint must stay local, even HTTPS ones.
  if (url.username || url.password || (localServer && !isPersonalOAuthLoopback(value))
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && localServer && isPersonalOAuthLoopback(value)))) {
    throw new Error(`OAuth ${field} 必须使用 HTTPS（HTTP 仅允许 MCP 与所有 OAuth 端点均为回环地址）`)
  }
  const server = new URL(serverUrl)
  if (server.protocol !== 'https:' && !(server.protocol === 'http:' && localServer)) throw new Error('OAuth MCP 服务器必须使用 HTTPS 或回环 HTTP')
  return url.toString()
}
