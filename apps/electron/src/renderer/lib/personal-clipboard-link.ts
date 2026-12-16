import Link from '@tiptap/extension-link'
import { PasteRule } from '@tiptap/core'
import { getFilenameFromPseudoUrl } from './personal-link-heuristics'

/** Link's paste rules run even with autolink/linkOnPaste disabled. Do not let
 * them recreate a stripped filename anchor or overwrite a real HTML link. */
export const PersonalClipboardLink = Link.extend({
  addPasteRules() {
    return (this.parent?.() ?? []).map(rule => new PasteRule({
      find: rule.find,
      handler: props => {
        const href = props.match.data?.href
        if (typeof href === 'string' && getFilenameFromPseudoUrl(href, props.match[0]) !== null) return null
        if (props.state.doc.rangeHasMark(props.range.from, props.range.to, this.type)) return null
        return rule.handler(props)
      },
    }))
  },
})
