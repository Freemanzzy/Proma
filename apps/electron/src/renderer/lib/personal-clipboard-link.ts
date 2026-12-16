import Link from '@tiptap/extension-link'
import { PasteRule } from '@tiptap/core'

/** Link's paste rules run even with autolink/linkOnPaste disabled. Preserve
 * every existing HTML href instead of replacing it with an inferred target. */
export const PersonalClipboardLink = Link.extend({
  addPasteRules() {
    return (this.parent?.() ?? []).map(rule => new PasteRule({
      find: rule.find,
      handler: props => {
        if (props.state.doc.rangeHasMark(props.range.from, props.range.to, this.type)) return null
        return rule.handler(props)
      },
    }))
  },
})
