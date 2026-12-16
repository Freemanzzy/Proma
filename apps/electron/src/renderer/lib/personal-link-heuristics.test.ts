import { describe, expect, test } from 'bun:test'
import { parseHTML } from 'linkedom'
import { FILENAME_LINK_EXTENSIONS, getFilenameFromPseudoUrl, parseLocalFileUrl, stripPseudoFilenameLinksFromHtml, stripTrailingUrlPunctuation } from './personal-link-heuristics'
import { htmlToMarkdown } from './markdown-rich-text'

function withDocument(run: () => void): void {
  const original = { document: globalThis.document, Node: globalThis.Node }
  const { document, Node } = parseHTML('<html><body></body></html>').window
  Object.assign(globalThis, { document, Node })
  try { run() } finally { Object.assign(globalThis, original) }
}

describe('personal filename-link heuristics', () => {
  test('every supported extension accepts only an exact bare filename label', () => {
    for (const ext of FILENAME_LINK_EXTENSIONS) {
      const filename = `install-result-2026-12-15.${ext}`
      expect(getFilenameFromPseudoUrl(`http://${filename}`, filename)).toBe(filename)
      expect(getFilenameFromPseudoUrl(`HTTPS://${filename.toUpperCase()}/`, ` ${filename} `)).toBe(filename)
    }
  })
  test('preserves original filename casing, including mixed-case historical samples', () => {
    expect(getFilenameFromPseudoUrl('http://personal.md', 'PERSONAL.md')).toBe('PERSONAL.md')
    expect(getFilenameFromPseudoUrl('https://安装结果.md', '安装结果.md')).toBe('安装结果.md')
    expect(getFilenameFromPseudoUrl('http://install-update.sh', 'install-update.sh')).toBe('install-update.sh')
    expect(getFilenameFromPseudoUrl('http://test-personal-scripts.py', 'test-personal-scripts.py')).toBe('test-personal-scripts.py')
  })
  test('real links, ports, credentials, paths, queries, fragments and different labels are unchanged', () => {
    for (const [href, label] of [
      ['https://proma.cool', 'proma.cool'], ['http://example.com', 'example.com'],
      ['https://github.com/a/b', 'b'], ['https://readme.md/docs', 'readme.md'],
      ['https://readme.md:443', 'readme.md'], ['http://readme.md:80', 'readme.md'],
      ['http://user@readme.md', 'readme.md'], ['http://readme.md?', 'readme.md'],
      ['http://readme.md#', 'readme.md'], ['http://readme.md', 'Documentation'],
      ['mailto:readme.md', 'readme.md'], ['http://readme%2emd', 'readme.md'],
      ['http://readme.md\\other', 'readme.md'], ['http://readme.md.', 'readme.md.'],
      ['http://.md', '.md'], ['readme.md', 'readme.md'],
    ]) expect(getFilenameFromPseudoUrl(href!, label!)).toBeNull()
  })
  test('strips full-width trailing punctuation literally or URL-encoded, not ASCII URL syntax', () => {
    const url = 'https://example.com/a?q=one%2Ftwo#part'
    for (const suffix of ['。', '，；：！？）」』', '、…】》〉］｝”’']) {
      expect(stripTrailingUrlPunctuation(url + suffix)).toBe(url)
      expect(stripTrailingUrlPunctuation(url + encodeURIComponent(suffix))).toBe(url)
      expect(stripTrailingUrlPunctuation(url + '。' + encodeURIComponent(suffix))).toBe(url)
    }
    for (const url of ['https://example.com/a_(b)', 'https://example.com/?q=%2F%3F%23', 'https://example.com/a。b', 'https://example.com/?q=x&v=2']) {
      expect(stripTrailingUrlPunctuation(url)).toBe(url)
    }
  })
  test('rich HTML paste unwraps filename anchors, preserving nested formatting and real links', () => withDocument(() => {
    const html = '<p><a href="http://PERSONAL.md"><strong>PERSONAL.md</strong></a> <a href="https://proma.cool">proma.cool</a> <a href="https://readme.md/docs">readme.md</a></p>'
    const cleaned = stripPseudoFilenameLinksFromHtml(html)
    expect(cleaned).not.toContain('href="http://PERSONAL.md"')
    expect(cleaned).toContain('<strong>PERSONAL.md</strong>')
    expect(cleaned).toContain('href="https://proma.cool"')
    expect(cleaned).toContain('href="https://readme.md/docs"')
    expect(stripPseudoFilenameLinksFromHtml(cleaned)).toBe(cleaned)
    expect(htmlToMarkdown(cleaned)).toContain('**PERSONAL.md**')
    expect(htmlToMarkdown(cleaned)).not.toContain('http://PERSONAL.md')
  }))
  test('serialization also protects draft/HTML conversion in rich and plain-text modes', () => withDocument(() => {
    for (const skipMarkdownEscape of [false, true]) {
      const md = htmlToMarkdown('<p><a href="http://install-update.sh">install-update.sh</a> <a href="http://example.com">example.com</a></p>', { skipMarkdownEscape })
      expect(md).toBe('install-update.sh [example.com](<http://example.com>)')
    }
    expect(stripPseudoFilenameLinksFromHtml('<a href="http://test.py">other.py</a>')).toContain('href=')
  }))
})

describe('local file URL parsing', () => {
  test('accepts absolute local and localhost URLs, including root-level filenames', () => {
    expect(parseLocalFileUrl('file:///tmp/invoice.pdf')).toBe('/tmp/invoice.pdf')
    expect(parseLocalFileUrl('file://localhost/tmp/invoice.pdf')).toBe('/tmp/invoice.pdf')
    expect(parseLocalFileUrl('FILE://LOCALHOST/report.md')).toBe('/report.md')
  })
  test('decodes spaces and Unicode exactly once', () => {
    expect(parseLocalFileUrl('file:///tmp/Katy%20Cole%20%E5%8F%91%E7%A5%A8.pdf')).toBe('/tmp/Katy Cole 发票.pdf')
    expect(parseLocalFileUrl('file:///tmp/中文文件.png')).toBe('/tmp/中文文件.png')
    expect(parseLocalFileUrl('file:///tmp/literal%2520%2523.md')).toBe('/tmp/literal%20%23.md')
  })
  test('strips URL query/fragment, but preserves encoded question/hash filename characters', () => {
    expect(parseLocalFileUrl('file:///tmp/invoice.pdf?download=1#page=2')).toBe('/tmp/invoice.pdf')
    expect(parseLocalFileUrl('file:///tmp/invoice.pdf#page=2?ignored')).toBe('/tmp/invoice.pdf')
    expect(parseLocalFileUrl('file:///tmp/a%23b%3Fc.html?view=1#top')).toBe('/tmp/a#b?c.html')
  })
  test('rejects remote hosts, UNC, credentials, ports and disguised authorities', () => {
    for (const url of [
      'file://server/share/report.pdf', 'file://localhost.example.com/tmp/report.pdf',
      'file://user@localhost/tmp/report.pdf', 'file://localhost:80/tmp/report.pdf',
      'file://%6cocalhost/tmp/report.pdf', 'file:////server/share/report.pdf',
      'file://localhost//server/report.pdf', 'file:///%2fserver/share/report.pdf',
      'file:///tmp/%5Cserver.pdf', 'file://localhost/tmp/a\\b.pdf',
    ]) expect(parseLocalFileUrl(url)).toBeNull()
  })
  test('rejects non-file schemes, relative/malformed URLs and invalid encodings', () => {
    for (const url of ['https://example.com/a.pdf', '/tmp/a.pdf', 'file:relative.pdf', 'file:/tmp/a.pdf', 'file://localhost', 'file:///tmp/%ZZ.pdf', 'file:///tmp/%E4.pdf']) {
      expect(parseLocalFileUrl(url)).toBeNull()
    }
  })
  test('rejects raw and encoded NUL/control characters instead of passing them to IPC', () => {
    for (const url of ['file:///tmp/a%00.pdf', 'file:///tmp/a%0a.pdf', 'file:///tmp/a%7f.pdf', 'file:///tmp/a\u0000.pdf', 'file:///tmp/a\n.pdf']) {
      expect(parseLocalFileUrl(url)).toBeNull()
    }
  })
})
