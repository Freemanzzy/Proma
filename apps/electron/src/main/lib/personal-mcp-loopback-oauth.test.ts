import { describe, expect, test } from 'bun:test'
import { isPersonalOAuthLoopback, requirePersonalOAuthUrl } from './personal-mcp-loopback-oauth'
import { buildWorkspaceMcpEntry } from './mcp-configuration-policy'

describe('personal OAuth loopback exception', () => {
  for (const host of ['127.0.0.1', '[::1]', 'localhost', 'LOCALHOST']) test(`allows exact loopback ${host}`, () => {
    const server = `http://${host}:3773/mcp`
    expect(isPersonalOAuthLoopback(server)).toBe(true)
    for (const path of ['/oauth/mcp/authorize', '/oauth/mcp/token', '/oauth/mcp/register', '/oauth/mcp/revoke', '/.well-known/oauth-protected-resource/mcp', '/']) {
      expect(requirePersonalOAuthUrl(`http://${host}:3773${path}`, 'endpoint', server)).toStartWith('http:')
    }
    expect(buildWorkspaceMcpEntry({ name: 't3', type: 'http', url: server, enabled: false, oauth: { authorizationEndpoint: `${server}/authorize`, tokenEndpoint: `${server}/token`, registrationEndpoint: `${server}/register` } }).enabled).toBe(false)
  })
  for (const host of ['localhost.evil.com', '127.0.0.1.nip.io', 'example.com', '127.0.0.2', '127.1', '2130706433', '0x7f000001', '[::ffff:127.0.0.1]', 'localhost.', 'localhost@evil.com', 'evil.com@localhost']) test(`rejects remote/ambiguous ${host}`, () => {
    expect(isPersonalOAuthLoopback(`http://${host}/`)).toBe(false)
    expect(() => requirePersonalOAuthUrl(`http://${host}/token`, 'token', 'http://127.0.0.1:3773/mcp')).toThrow()
    expect(() => requirePersonalOAuthUrl('http://localhost/token', 'token', `http://${host}/mcp`)).toThrow()
  })
  test('HTTPS remains mandatory for remote servers and mixed endpoints are rejected', () => {
    expect(requirePersonalOAuthUrl('https://oauth.example/token', 'token', 'https://mcp.example/mcp')).toBe('https://oauth.example/token')
    expect(() => requirePersonalOAuthUrl('http://localhost/token', 'token', 'https://mcp.example/mcp')).toThrow('HTTPS')
    for (const protocol of ['http:', 'https:']) expect(() => requirePersonalOAuthUrl(`${protocol}//remote.example/token`, 'token', 'http://localhost/mcp')).toThrow()
    expect(() => buildWorkspaceMcpEntry({ name: 'x', type: 'http', url: 'http://localhost/mcp', oauth: { authorizationEndpoint: 'http://localhost/authorize', tokenEndpoint: 'http://remote.example/token' } })).toThrow('HTTPS')
  })
})
