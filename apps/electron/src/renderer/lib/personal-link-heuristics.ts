/** Clipboard applications sometimes turn bare filenames into HTTP domain links. */
export const FILENAME_LINK_EXTENSIONS: ReadonlySet<string> = new Set([
  'md', 'markdown', 'txt', 'json', 'jsonl', 'yaml', 'yml', 'toml',
  'sh', 'bash', 'zsh', 'py', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'css', 'scss', 'html', 'htm', 'csv', 'tsv', 'log', 'sql', 'swift',
  'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'rb', 'php',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
])

// Only sentence punctuation/closing full-width delimiters, not ASCII URL syntax.
const TRAILING_PUNCTUATION = '。，；：！？、…）］｝】》〉」』〕〗〙〛”’'
const trailingPunctuationPattern = new RegExp(`(?:[${TRAILING_PUNCTUATION}]|${Array.from(TRAILING_PUNCTUATION, c => encodeURIComponent(c)).join('|')})+$`, 'i')

/** Preserve the rest of the URL verbatim (including percent-escaped URL syntax). */
export function stripTrailingUrlPunctuation(href: string): string {
  return href.replace(trailingPunctuationPattern, '')
}

/** Return the original-cased filename, never a path, credentialed URL or real web link. */
export function getFilenameFromPseudoUrl(href: string, text: string): string | null {
  const match = /^https?:\/\/([^\s/?#:@\\%]+)\/?$/i.exec(href)
  if (!match) return null
  const host = match[1]!
  const label = text.trim()
  if (label.toLowerCase() !== host.toLowerCase()) return null
  const dot = host.lastIndexOf('.')
  if (dot <= 0 || !FILENAME_LINK_EXTENSIONS.has(host.slice(dot + 1).toLowerCase())) return null
  // Do not interpret escaped authority syntax or an invalid hostname as a filename.
  try {
    new URL(href)
  } catch { return null }
  return label
}

/** TipTap's default HTML paste must see the cleaned anchors too, not only serialization. */
export function stripPseudoFilenameLinksFromHtml(html: string): string {
  const container = document.createElement('div')
  container.innerHTML = html
  let changed = false
  for (const anchor of Array.from(container.querySelectorAll('a[href]'))) {
    if (getFilenameFromPseudoUrl(anchor.getAttribute('href') ?? '', anchor.textContent ?? '') !== null) {
      anchor.replaceWith(...Array.from(anchor.childNodes))
      changed = true
    }
  }
  return changed ? container.innerHTML : html
}

/** Parse only local file URL authorities. Decode the pathname exactly once;
 * raw ?/# suffixes are URL metadata, encoded %3F/%23 remain filename characters.
 * This never authorizes a path: the existing session-scoped resolver must do that.
 */
export function parseLocalFileUrl(href: string): string | null {
  if (!/^file:\/\//i.test(href) || /[\u0000-\u001f\u007f\\]/.test(href)) return null
  const authority = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(href)
  if (!authority || !/^(?:localhost)?$/i.test(authority[1]!)) return null
  try {
    const url = new URL(href)
    // Chromium retains localhost; Node/Bun normalize that same local authority to empty.
    if (url.protocol !== 'file:' || (url.hostname && url.hostname.toLowerCase() !== 'localhost') || url.username || url.password || url.port) return null
    const path = decodeURIComponent(url.pathname)
    if (!path.startsWith('/') || path.startsWith('//') || /[\u0000-\u001f\u007f\\]/.test(path)) return null
    return path
  } catch { return null }
}
