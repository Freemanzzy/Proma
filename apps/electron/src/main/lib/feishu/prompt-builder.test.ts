import { describe, expect, test } from 'bun:test'
import type { Client as LarkClient } from '@larksuiteoapi/node-sdk'
import {
  fetchQuotedMessage,
  resolveQuotedAttachment,
  uniqueAttachmentFileName,
  type QuotedMessage,
} from './prompt-builder'

function mockClient(item: Record<string, unknown> | undefined): LarkClient {
  return {
    im: { v1: { message: { get: async () => ({ data: { items: item ? [item] : [] } }) } } },
  } as unknown as LarkClient
}

describe('fetchQuotedMessage', () => {
  test('文件消息解析出 chat_id、file_key 与文件名', async () => {
    const quoted = await fetchQuotedMessage(mockClient({
      msg_type: 'file',
      chat_id: 'oc_chat',
      body: { content: JSON.stringify({ file_key: 'file_v3_x', file_name: 'a.csv' }) },
    }), 'om_parent')
    expect(quoted?.chatId).toBe('oc_chat')
    expect(quoted?.fileKey).toBe('file_v3_x')
    expect(quoted?.fileName).toBe('a.csv')
    expect(quoted?.content).toContain('a.csv')
  })

  test('图片消息解析出 image_key', async () => {
    const quoted = await fetchQuotedMessage(mockClient({
      msg_type: 'image',
      chat_id: 'oc_chat',
      body: { content: JSON.stringify({ image_key: 'img_v3_x' }) },
    }), 'om_parent')
    expect(quoted?.imageKey).toBe('img_v3_x')
  })
})

describe('uniqueAttachmentFileName', () => {
  test('不重名时保持原名', () => {
    expect(uniqueAttachmentFileName('a.csv', 'file_v3_abcdefgh12', ['b.csv'])).toBe('a.csv')
  })
  test('重名时在扩展名前加 key 后缀', () => {
    expect(uniqueAttachmentFileName('a.csv', 'file_v3_abcdefgh12', ['a.csv'])).toBe('a-cdefgh12.csv')
    expect(uniqueAttachmentFileName('README', 'file_v3_abcdefgh12', ['README'])).toBe('README-cdefgh12')
  })
  test('加后缀后仍冲突时继续递增', () => {
    expect(uniqueAttachmentFileName('a.csv', 'file_v3_abcdefgh12', ['a.csv', 'a-cdefgh12.csv']))
      .toBe('a-cdefgh12-2.csv')
  })
})

describe('resolveQuotedAttachment', () => {
  const base: QuotedMessage = {
    messageId: 'om_parent',
    contentType: 'file',
    content: '',
    chatId: 'oc_chat',
    fileKey: 'file_v3_x',
    fileName: 'a.csv',
  }

  test('同一 chat 的文件消息返回文件引用', () => {
    expect(resolveQuotedAttachment(base, 'oc_chat')).toEqual({
      kind: 'file', messageId: 'om_parent', fileKey: 'file_v3_x', fileName: 'a.csv',
    })
  })

  test('缺少文件名时使用 file_key 兜底', () => {
    const ref = resolveQuotedAttachment({ ...base, fileName: undefined }, 'oc_chat')
    expect(ref?.kind === 'file' && ref.fileName).toBe('feishu-file_v3_x')
  })

  test('同一 chat 的图片消息返回图片引用', () => {
    expect(resolveQuotedAttachment(
      { ...base, contentType: 'image', fileKey: undefined, imageKey: 'img_v3_x' }, 'oc_chat',
    )).toEqual({ kind: 'image', messageId: 'om_parent', imageKey: 'img_v3_x' })
  })

  test('chat_id 不一致或缺失时不下载', () => {
    expect(resolveQuotedAttachment(base, 'oc_other')).toBeUndefined()
    expect(resolveQuotedAttachment({ ...base, chatId: undefined }, 'oc_chat')).toBeUndefined()
  })

  test('文本消息或未引用时不下载', () => {
    expect(resolveQuotedAttachment({ ...base, contentType: 'text' }, 'oc_chat')).toBeUndefined()
    expect(resolveQuotedAttachment(undefined, 'oc_chat')).toBeUndefined()
  })
})
