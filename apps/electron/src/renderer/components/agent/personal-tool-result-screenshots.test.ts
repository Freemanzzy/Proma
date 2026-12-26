import { describe, expect, test } from 'bun:test'
import { extractToolResultScreenshots } from './personal-tool-result-screenshots'

const pi = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
const anthropic = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/2Q==' } }
const saved = { localPath: '/fixture/attachments/cua.png', filename: 'cua.png', mimeType: 'image/png', bytes: 5 }

describe('工具结果截图提取', () => {
  test('Given Pi 与 Anthropic 内嵌图片 When 提取 Then 仅图片构造 data URL', () => {
    expect(extractToolResultScreenshots([{ type: 'text', text: 'done' }, pi, anthropic], null)).toEqual([
      { mimeType: 'image/png', inlineDataUrl: 'data:image/png;base64,aGVsbG8=' },
      { mimeType: 'image/jpeg', inlineDataUrl: 'data:image/jpeg;base64,/9j/2Q==' },
    ])
  })
  test('Given 内嵌图与落盘图并存 When 提取 Then 按图片索引合并且不重复', () => {
    expect(extractToolResultScreenshots([pi], { screenshots: [saved] })).toEqual([
      { mimeType: 'image/png', inlineDataUrl: 'data:image/png;base64,aGVsbG8=', localPath: saved.localPath, filename: saved.filename },
    ])
  })
  test('Given 历史截断占位 When 提取 Then 保留原索引并回退本地附件', () => {
    expect(extractToolResultScreenshots([{ type: 'image', _truncated: true }, pi], { screenshots: [saved, { ...saved, localPath: '/fixture/attachments/second.png', filename: 'second.png' }] })).toEqual([
      { mimeType: 'image/png', localPath: saved.localPath, filename: saved.filename },
      { mimeType: 'image/png', localPath: '/fixture/attachments/second.png', filename: 'second.png', inlineDataUrl: 'data:image/png;base64,aGVsbG8=' },
    ])
  })
  test('Given 只有落盘项或只有部分落盘项 When 提取 Then 保留其余有效图片', () => {
    expect(extractToolResultScreenshots(undefined, { screenshots: [saved] })).toEqual([{ mimeType: saved.mimeType, localPath: saved.localPath, filename: saved.filename }])
    expect(extractToolResultScreenshots([pi, anthropic], { screenshots: [saved] })).toHaveLength(2)
  })
  test('Given 非法 MIME/空数据/未知格式 When 提取 Then 安全过滤', () => {
    const invalid = [null, [], { ...pi, mimeType: 'image/svg+xml' }, { ...pi, data: '' }, { ...pi, data: ' ' }, { ...pi, data: 'not-base64!' }, { ...pi, data: '=' }, { ...pi, data: 'abc' }, { ...anthropic, source: { ...anthropic.source, type: 'url' } }, { ...anthropic, source: { ...anthropic.source, data: '' } }]
    expect(extractToolResultScreenshots(invalid, { screenshots: [] })).toEqual([])
    for (const value of [null, 'text', {}, { screenshots: 'bad' }]) expect(extractToolResultScreenshots('text', value)).toEqual([])
  })
  test('Given 落盘项字段非法 When 提取 Then 不尝试读取不完整附件', () => {
    for (const overrides of [{ localPath: '' }, { localPath: 1 }, { filename: ' ' }, { mimeType: 'text/html' }]) expect(extractToolResultScreenshots([], { screenshots: [{ ...saved, ...overrides }] })).toEqual([])
  })
  test('Given 白名单中的 MIME When 提取 Then 均可展示', () => {
    for (const mimeType of ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']) expect(extractToolResultScreenshots([{ ...pi, mimeType }], {})).toEqual([{ mimeType, inlineDataUrl: `data:${mimeType};base64,${pi.data}` }])
  })
  test('Given 历史截断且前一张落盘失败后一张成功 When 提取 Then 按 imageIndex 对齐不串图', () => {
    const secondSaved = { ...saved, localPath: '/fixture/attachments/second.png', filename: 'second.png', imageIndex: 1 }
    expect(extractToolResultScreenshots([{ type: 'image', _truncated: true }, { type: 'image', _truncated: true }], { screenshots: [secondSaved] })).toEqual([
      { mimeType: 'image/png', localPath: secondSaved.localPath, filename: secondSaved.filename },
    ])
    expect(extractToolResultScreenshots([pi, { type: 'image', _truncated: true }], { screenshots: [secondSaved] })).toEqual([
      { mimeType: 'image/png', inlineDataUrl: 'data:image/png;base64,aGVsbG8=' },
      { mimeType: 'image/png', localPath: secondSaved.localPath, filename: secondSaved.filename },
    ])
  })
  test('Given 超过 8 张截图 When 提取 Then 最多返回 8 张合并结果', () => {
    expect(extractToolResultScreenshots(Array(12).fill(pi), { screenshots: Array(12).fill(saved) })).toHaveLength(8)
    expect(extractToolResultScreenshots([], { screenshots: Array(12).fill(saved) })).toHaveLength(8)
    expect(extractToolResultScreenshots([{ ...pi, mimeType: 'text/html' }, ...Array(8).fill(pi)], {})).toHaveLength(8)
  })
})
