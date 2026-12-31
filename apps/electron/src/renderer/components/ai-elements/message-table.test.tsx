import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageResponse } from './message'

const table = '| 批次 | 占比 |\n| --- | ---: |\n| 第 1 批 | 90.5% |'

test('每张消息表格独立滚动，正文留在外面，保留原生表格和列对齐', () => {
  const html = renderToStaticMarkup(<MessageResponse>{`${table}\n\n说明\n\n${table}`}</MessageResponse>)
  expect(html.match(/<div class="message-table-scroll"><table>/g)).toHaveLength(2)
  expect(html).toMatch(/<\/table><\/div>\s*<p>说明<\/p>\s*<div class="message-table-scroll">/)
  expect(html).toContain('<td style="text-align:right">90.5%</td>')
  expect(html).not.toContain('node=')
})

test('Web Remote 沿用原来的表格滚动面，不嵌套桌面滚动条', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { __PROMA_WEB_REMOTE__: true } })
    const html = renderToStaticMarkup(<MessageResponse>{table}</MessageResponse>)
    expect(html).toContain('<table>')
    expect(html).not.toContain('message-table-scroll')
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
