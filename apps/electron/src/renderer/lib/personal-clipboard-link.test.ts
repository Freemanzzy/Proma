import { describe, expect, test } from 'bun:test'
import { PasteRule } from '@tiptap/core'
import { Schema } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import { PersonalClipboardLink } from './personal-clipboard-link'

const schema = new Schema({
  nodes: { doc: { content: 'text*' }, text: {} },
  marks: { link: { attrs: { href: {} } } },
})
function runRule(text: string, inferredHref: string, existingHref?: string): number {
  let calls = 0
  const original = new PasteRule({ find: /./g, handler: () => { calls++ } })
  const rules = (PersonalClipboardLink.config.addPasteRules as () => PasteRule[]).call({
    parent: () => [original], type: schema.marks.link,
  })
  const doc = schema.node('doc', null, [schema.text(text, existingHref ? [schema.mark('link', { href: existingHref })] : [])])
  const match = Object.assign([text], { index: 0, input: text, data: { href: inferredHref } })
  rules[0]!.handler({ state: EditorState.create({ doc }), range: { from: 0, to: text.length }, match } as unknown as Parameters<PasteRule['handler']>[0])
  return calls
}

describe('personal clipboard Link paste rules', () => {
  test('cannot recreate filenames after HTML sanitizer or on plain-text domain detection', () => {
    expect(runRule('PERSONAL.md', 'http://PERSONAL.md')).toBe(0)
    expect(runRule('test-personal-scripts.py', 'http://test-personal-scripts.py')).toBe(0)
  })
  test('never replaces an existing real HTML link with an inferred default HTTP target', () => {
    expect(runRule('proma.cool', 'http://proma.cool', 'https://proma.cool')).toBe(0)
    expect(runRule('readme.md', 'http://readme.md', 'https://readme.md/docs')).toBe(0)
  })
  test('keeps existing paste behavior for real bare domains and explicit URLs', () => {
    expect(runRule('proma.cool', 'http://proma.cool')).toBe(1)
    expect(runRule('https://example.com', 'https://example.com')).toBe(1)
    expect(runRule('https://readme.md/docs', 'https://readme.md/docs')).toBe(1)
  })
})
