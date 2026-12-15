/** Read failures are neither valid diff content nor an empty diff. */
export interface DiffDisplayInput {
  loading: boolean
  previewOnly: boolean
  isOfficePreview: boolean
  unsupportedPreviewReason: string
  oldContent: string
  newContent: string
}
export function resolveDiffDisplay(input: DiffDisplayInput): {
  view: 'loading' | 'unsupported' | 'preview' | 'diff'
  shouldCloseEmptyDiff: boolean
} {
  const view = input.loading ? 'loading'
    : input.unsupportedPreviewReason ? 'unsupported'
    : input.previewOnly || input.isOfficePreview ? 'preview'
    : 'diff'
  return {
    view,
    shouldCloseEmptyDiff: view === 'diff' && input.oldContent === input.newContent,
  }
}
