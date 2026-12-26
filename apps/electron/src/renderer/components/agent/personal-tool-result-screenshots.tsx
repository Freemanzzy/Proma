import * as React from 'react'
import { useAtomValue } from 'jotai'
import { currentAgentSessionIdAtom } from '../../atoms/agent-atoms'
import { ImageLightbox, type LightboxImage } from '../ui/image-lightbox'
import { readAttachedImageBase64 } from './attached-image-read'

export interface ToolResultScreenshotItem {
  inlineDataUrl?: string
  localPath?: string
  filename?: string
  mimeType: string
}
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function imageMime(value: unknown): string | undefined {
  return typeof value === 'string' && IMAGE_MIMES.has(value) ? value : undefined
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }

/** 保留图片槽位，包括历史截断占位，确保内嵌图与附件按原图片索引合并而不重复或错位展示。 */
export function extractToolResultScreenshots(resultContent: unknown, toolUseResult: unknown): ToolResultScreenshotItem[] {
  const imageBlocks = Array.isArray(resultContent) ? resultContent.filter(value => record(value).type === 'image') : []
  const attachments = record(toolUseResult).screenshots
  const saved = Array.isArray(attachments) ? attachments : []
  const savedByIndex = new Map<number, Record<string, unknown>>()
  let maxIndex = imageBlocks.length - 1
  for (let i = 0; i < saved.length; i++) {
    const attachment = record(saved[i])
    const targetIndex = typeof attachment.imageIndex === 'number' && Number.isInteger(attachment.imageIndex) && attachment.imageIndex >= 0
      ? attachment.imageIndex : i
    if (!savedByIndex.has(targetIndex)) savedByIndex.set(targetIndex, attachment)
    if (targetIndex > maxIndex) maxIndex = targetIndex
  }
  const screenshots: ToolResultScreenshotItem[] = []
  for (let index = 0; index <= maxIndex && screenshots.length < 8; index++) {
    const block = record(imageBlocks[index])
    const source = record(block.source)
    const mimeType = imageMime(block.mimeType) ?? (source.type === 'base64' ? imageMime(source.media_type) : undefined)
    const data = imageMime(block.mimeType) ? block.data : source.type === 'base64' ? source.data : undefined
    const base64 = typeof data === 'string' ? data.replace(/\s/g, '') : ''
    const inlineDataUrl = mimeType && base64.length > 0 && base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64)
      ? `data:${mimeType};base64,${base64}` : undefined
    const attachment = savedByIndex.get(index) ?? {}
    const savedMime = imageMime(attachment.mimeType)
    const localPath = savedMime && nonempty(attachment.localPath) && nonempty(attachment.filename) ? attachment.localPath : undefined
    if (inlineDataUrl || localPath) {
      screenshots.push({
        mimeType: localPath ? savedMime! : mimeType!,
        ...(inlineDataUrl ? { inlineDataUrl } : {}),
        ...(localPath ? { localPath, filename: attachment.filename as string } : {}),
      })
    }
  }
  return screenshots
}

function ScreenshotThumbnail({ item, sessionId, isWebRemote, onLoaded, onOpen }: {
  item: ToolResultScreenshotItem
  sessionId: string | null
  isWebRemote: boolean
  onLoaded: (src: string) => void
  onOpen: () => void
}): React.ReactElement {
  const [localSrc, setLocalSrc] = React.useState<string>()
  const [failed, setFailed] = React.useState(false)
  const src = item.inlineDataUrl ?? localSrc
  React.useEffect(() => {
    let cancelled = false
    setLocalSrc(undefined)
    setFailed(false)
    if (item.inlineDataUrl || !item.localPath) return
    // 仅在截图卡片挂载时读取；不预先加载整段历史中的附件。
    void readAttachedImageBase64(window.electronAPI, item.localPath, sessionId, isWebRemote).then(base64 => {
      if (cancelled) return
      if (!base64) { setFailed(true); return }
      setLocalSrc(`data:${item.mimeType};base64,${base64}`)
    }).catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [item.inlineDataUrl, item.localPath, item.mimeType, sessionId, isWebRemote])
  React.useEffect(() => { if (src) onLoaded(src) }, [src, onLoaded])
  return (
    <button
      type="button"
      disabled={!src || failed}
      onClick={onOpen}
      title={failed ? '截图无法读取' : '点击放大截图'}
      aria-label={failed ? '截图无法读取' : `放大 ${item.filename ?? '操作截图'}`}
      className="flex h-24 max-w-[200px] items-center justify-center overflow-hidden rounded-lg border border-border/50 bg-muted/20 transition-colors hover:border-primary/50 hover:bg-muted/40 disabled:cursor-default"
    >
      {failed ? <span className="px-5 text-xs text-muted-foreground" role="status">截图无法读取</span>
        : src ? <img src={src} alt={item.filename ?? '操作截图'} className="h-24 max-w-[200px] object-contain" loading="lazy" onError={() => setFailed(true)} />
          : <span className="w-36 animate-pulse text-xs text-muted-foreground" role="status">正在加载截图…</span>}
    </button>
  )
}

export function ToolResultScreenshots({ screenshots }: { screenshots: ToolResultScreenshotItem[] }): React.ReactElement | null {
  const sessionId = useAtomValue(currentAgentSessionIdAtom)
  const isWebRemote = (window as Window & { __PROMA_WEB_REMOTE__?: boolean }).__PROMA_WEB_REMOTE__ === true
  const [loaded, setLoaded] = React.useState<Record<string, string>>({})
  const [active, setActive] = React.useState<number | null>(null)
  const keyFor = (index: number): string => `${sessionId}:${screenshots[index]?.localPath ?? index}`
  const onLoaded = React.useMemo(() => screenshots.map((_, index) => (src: string): void => {
    const key = `${sessionId}:${screenshots[index]?.localPath ?? index}`
    setLoaded(previous => previous[key] === src ? previous : { ...previous, [key]: src })
  }), [screenshots, sessionId])
  const ready = screenshots.flatMap((item, index) => {
    const src = item.inlineDataUrl ?? loaded[keyFor(index)]
    if (!src) return []
    const image: LightboxImage = {
      src, alt: item.filename ?? `操作截图 ${index + 1}`,
      ...(!isWebRemote && item.localPath && item.filename ? {
        onSave: () => { void window.electronAPI.saveImageAs(item.localPath!, item.filename!).catch(() => {}) },
      } : {}),
    }
    return [{ index, image }]
  })
  if (screenshots.length === 0) return null
  return (
    <div className="my-2 ml-5.5 flex flex-wrap gap-2">
      {screenshots.map((item, index) => (
        <ScreenshotThumbnail key={keyFor(index)} item={item} sessionId={sessionId} isWebRemote={isWebRemote} onLoaded={onLoaded[index]!} onOpen={() => setActive(index)} />
      ))}
      <ImageLightbox
        open={active !== null}
        onOpenChange={open => { if (!open) setActive(null) }}
        images={ready.map(item => item.image)}
        index={Math.max(0, ready.findIndex(item => item.index === active))}
        onIndexChange={index => setActive(ready[index]?.index ?? null)}
      />
    </div>
  )
}
