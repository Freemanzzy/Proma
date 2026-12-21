import { describe, expect, test } from 'bun:test'
import {
  fetchCodexRemoteModels,
  listCodexModels,
  remoteCodexModelToPiModel,
} from './pi-model-registry'
import type { CodexOAuthCredentials } from '@proma/shared'

const credentials = {} as never
const validCredentials: CodexOAuthCredentials = {
  access: 'access-token-not-for-logs',
  refresh: 'refresh-token-not-for-logs',
  expires: Date.now() + 60_000,
  accountId: 'account-id',
}

function listWithSdkModels(models: { id: string; name: string }[]) {
  return listCodexModels(credentials, async () => ({
    getAvailable: async () => models as never,
  }))
}

describe('Codex remote catalog', () => {
  test('请求官方目录并过滤不可调用或隐藏模型，不泄露 token', async () => {
    let requestUrl = ''
    let requestHeaders: Headers | undefined
    const models = await listCodexModels(
      validCredentials,
      async () => ({ getAvailable: async () => [{ id: 'gpt-6-sol', name: 'Static Sol' }] as never }),
      {
        clientVersion: 'test-client-1',
        fetchFn: async (input, init) => {
          requestUrl = String(input)
          requestHeaders = new Headers(init?.headers)
          return Response.json({
            models: [
              { slug: 'remote-visible', display_name: 'Remote Visible', visibility: 'list', supported_in_api: true },
              { slug: 'remote-visible', display_name: 'Duplicate' },
              { slug: 'hidden', visibility: 'hide' },
              { slug: 'unsupported', supported_in_api: false },
              { slug: '   ' },
            ],
          })
        },
      },
    )

    expect(requestUrl).toBe('https://chatgpt.com/backend-api/codex/models?client_version=test-client-1')
    expect(requestHeaders?.get('authorization')).toBe(`Bearer ${validCredentials.access}`)
    expect(requestHeaders?.get('chatgpt-account-id')).toBe(validCredentials.accountId)
    expect(requestHeaders?.get('originator')).toBe('pi')
    expect(requestHeaders?.get('user-agent')).toContain('Proma/')
    expect(models.map(({ id }) => id)).toContain('remote-visible')
    expect(models.filter(({ id }) => id === 'remote-visible')).toHaveLength(1)
    expect(models.some(({ id }) => id === 'hidden' || id === 'unsupported')).toBe(false)
  })

  test('远端失败时返回静态列表且错误不包含 token', async () => {
    const result = await listCodexModels(
      validCredentials,
      async () => ({ getAvailable: async () => [{ id: 'static-model', name: 'Static Model' }] as never }),
      { fetchFn: async () => new Response('nope', { status: 503 }) },
    )

    expect(result.some(({ id }) => id === 'static-model')).toBe(true)
    const error = await fetchCodexRemoteModels(validCredentials, {
      fetchFn: async () => new Response('nope', { status: 401 }),
    }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(validCredentials.access)
    expect((error as Error).message).not.toContain(validCredentials.refresh)
  })

  test('远端能力字段映射为可发送的 Pi Codex 模型', () => {
    const model = remoteCodexModelToPiModel({
      slug: 'remote-reasoning',
      display_name: 'Remote Reasoning',
      max_context_window: 321_000,
      context_window: 128_000,
      input_modalities: ['text', 'image'],
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high', description: 'deep' }],
    })

    expect(model).toMatchObject({
      id: 'remote-reasoning',
      name: 'Remote Reasoning',
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      contextWindow: 321_000,
      maxTokens: 128_000,
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: { low: 'low', high: 'high' },
    })
  })
})

describe('listCodexModels patch merging', () => {
  test('adds complete patched models missing from the SDK list and preserves SDK-first order', async () => {
    const models = await listWithSdkModels([
      { id: 'sdk-model', name: 'SDK Model' },
    ])

    expect(models.map(({ id }) => id)).toEqual([
      'sdk-model',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6.1-sol',
      'gpt-6-luna',
    ])
  })

  test('does not duplicate a patched model already present in the SDK list', async () => {
    const models = await listWithSdkModels([
      { id: 'gpt-6.1-sol', name: 'SDK GPT-6.1 Sol' },
    ])

    expect(models.filter(({ id }) => id === 'gpt-6.1-sol')).toHaveLength(1)
  })

  test('filters unsupported model prefixes after merging', async () => {
    const models = await listWithSdkModels([
      { id: 'gpt-5.5-mini', name: 'Unsupported GPT-5.5 Mini' },
    ])

    expect(models.some(({ id }) => id.startsWith('gpt-5.5'))).toBe(false)
    expect(models.some(({ id }) => id === 'gpt-6.1-sol')).toBe(true)
  })
})
