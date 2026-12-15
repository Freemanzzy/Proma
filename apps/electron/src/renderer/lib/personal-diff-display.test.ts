import { describe, expect, test } from 'bun:test'
import { resolveDiffDisplay, type DiffDisplayInput } from './personal-diff-display'
const diff: DiffDisplayInput = {
  loading: false, previewOnly: false, isOfficePreview: false,
  unsupportedPreviewReason: '', oldContent: 'before', newContent: 'after',
}
const error = '不是普通文件，无法读取'
describe('diff read failure display and empty-close decisions', () => {
  test('a loaded changed ordinary file shows diff and stays open', () => {
    expect(resolveDiffDisplay(diff)).toEqual({ view: 'diff', shouldCloseEmptyDiff: false })
  })
  test('a FIFO replacing an open diff hides stale content and stays open', () => {
    expect(resolveDiffDisplay({ ...diff, unsupportedPreviewReason: error })).toEqual({ view: 'unsupported', shouldCloseEmptyDiff: false })
  })
  test('a special file failing its first read is not an empty diff', () => {
    expect(resolveDiffDisplay({ ...diff, unsupportedPreviewReason: error, oldContent: '', newContent: '' })).toEqual({ view: 'unsupported', shouldCloseEmptyDiff: false })
  })
  test('an error with identical stale contents still cannot close the panel', () => {
    expect(resolveDiffDisplay({ ...diff, unsupportedPreviewReason: error, oldContent: 'stale', newContent: 'stale' })).toEqual({ view: 'unsupported', shouldCloseEmptyDiff: false })
  })
  test('ordinary file recovery clears the failure and restores diff display', () => {
    const failed = { ...diff, unsupportedPreviewReason: error }
    expect(resolveDiffDisplay(failed).view).toBe('unsupported')
    expect(resolveDiffDisplay({ ...failed, unsupportedPreviewReason: '', newContent: 'recovered' })).toEqual({ view: 'diff', shouldCloseEmptyDiff: false })
  })
  test('a successful equal-content recovery retains the existing empty-diff close behavior', () => {
    expect(resolveDiffDisplay({ ...diff, oldContent: 'same', newContent: 'same' })).toEqual({ view: 'diff', shouldCloseEmptyDiff: true })
    expect(resolveDiffDisplay({ ...diff, oldContent: '', newContent: '' })).toEqual({ view: 'diff', shouldCloseEmptyDiff: true })
  })
  test('pending reads do not close an initially empty panel', () => {
    expect(resolveDiffDisplay({ ...diff, loading: true, oldContent: '', newContent: '' })).toEqual({ view: 'loading', shouldCloseEmptyDiff: false })
  })
  test('plain previews never close for an empty body and still show read errors', () => {
    expect(resolveDiffDisplay({ ...diff, previewOnly: true, oldContent: '', newContent: '' })).toEqual({ view: 'preview', shouldCloseEmptyDiff: false })
    expect(resolveDiffDisplay({ ...diff, previewOnly: true, unsupportedPreviewReason: error })).toEqual({ view: 'unsupported', shouldCloseEmptyDiff: false })
  })
  test('Office previews retain their own rendering but errors take priority', () => {
    expect(resolveDiffDisplay({ ...diff, isOfficePreview: true })).toEqual({ view: 'preview', shouldCloseEmptyDiff: false })
    expect(resolveDiffDisplay({ ...diff, isOfficePreview: true, unsupportedPreviewReason: error })).toEqual({ view: 'unsupported', shouldCloseEmptyDiff: false })
  })
})
