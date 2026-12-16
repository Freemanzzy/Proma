import { describe, expect, test } from 'bun:test'
import { parseHTML } from 'linkedom'
import { FILENAME_LINK_EXTENSIONS, getFilenameFromPseudoUrl, stripPseudoFilenameLinksFromHtml, stripTrailingUrlPunctuation } from './personal-link-heuristics'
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
