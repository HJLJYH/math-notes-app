import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { FileRecord } from '../database'
import { isImage, isText, useObjectUrl, useTextContent } from '../preview'

export interface AttachmentViewerProps {
  files: FileRecord[]
  index: number
  onNavigate: (index: number) => void
  onClose: () => void
  onOpenExternal: (file: FileRecord) => void
}

type Point = { x: number; y: number }
type Transform = { scale: number; x: number; y: number }
const MIN_SCALE = 1
const MAX_SCALE = 6
const TAP_SCALE = 2.5
const SWIPE_DISTANCE = 56
const clampScale = (scale: number) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale))

/** Image with pinch zoom, pan, double-tap zoom and swipe-to-navigate when not zoomed. */
function ZoomableImage({ src, alt, onSwipe }: { src: string; alt: string; onSwipe: (direction: -1 | 1) => void }) {
  const stage = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const view = useRef<Transform>({ scale: MIN_SCALE, x: 0, y: 0 })
  const pointers = useRef(new Map<number, Point>())
  const gesture = useRef({ scale: MIN_SCALE, x: 0, y: 0, distance: 0, origin: { x: 0, y: 0 }, start: { x: 0, y: 0 }, downAt: 0, moved: 0 })
  const lastTap = useRef(0)

  function limits(scale: number) {
    const box = stage.current, img = image.current
    if (!box || !img) return { maxX: 0, maxY: 0 }
    return {
      maxX: Math.max(0, img.offsetWidth * scale / 2 - box.clientWidth / 2),
      maxY: Math.max(0, img.offsetHeight * scale / 2 - box.clientHeight / 2),
    }
  }
  function apply(next: Transform) {
    const scale = clampScale(next.scale)
    const { maxX, maxY } = limits(scale)
    view.current = {
      scale,
      x: Math.max(-maxX, Math.min(maxX, next.x)),
      y: Math.max(-maxY, Math.min(maxY, next.y)),
    }
    if (image.current) image.current.style.transform = `translate(${view.current.x}px, ${view.current.y}px) scale(${view.current.scale})`
  }
  /** Keeps the image point under `from` (client coordinates) under `to`. */
  function zoomAt(requested: number, from: Point, to: Point) {
    const box = stage.current
    if (!box) return
    const previous = view.current
    const scale = clampScale(requested)
    // Already at the limit: pinching further must not drag the image around.
    if (scale === previous.scale) return
    const rect = box.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    // The image is centred in the stage, so the stage centre is the transform origin.
    const qx = (from.x - centerX - previous.x) / previous.scale
    const qy = (from.y - centerY - previous.y) / previous.scale
    apply({ scale, x: to.x - centerX - qx * scale, y: to.y - centerY - qy * scale })
  }
  function down(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* no pointer capture outside a real browser */ }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = gesture.current
    g.scale = view.current.scale; g.x = view.current.x; g.y = view.current.y
    g.start = { x: e.clientX, y: e.clientY }; g.downAt = Date.now(); g.moved = 0
    const [a, b] = [...pointers.current.values()]
    if (a && b) {
      g.distance = Math.hypot(a.x - b.x, a.y - b.y)
      g.origin = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    }
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = gesture.current
    const [a, b] = [...pointers.current.values()]
    if (a && b) {
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      if (g.distance > 0) zoomAt(g.scale * distance / g.distance, g.origin, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    } else if (a) {
      g.moved = Math.max(g.moved, Math.hypot(a.x - g.start.x, a.y - g.start.y))
      if (g.scale > MIN_SCALE) apply({ scale: g.scale, x: g.x + a.x - g.start.x, y: g.y + a.y - g.start.y })
    }
  }
  function up(e: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(e.pointerId)) return
    const g = gesture.current
    const [rest] = [...pointers.current.values()]
    if (rest) {
      // A finger left on screen becomes the new pan anchor; lifting it is not a tap or swipe.
      g.scale = view.current.scale; g.x = view.current.x; g.y = view.current.y
      g.start = rest; g.distance = 0; g.moved = 12
      return
    }
    if (e.type === 'pointercancel') return
    const dx = e.clientX - g.start.x
    const dy = e.clientY - g.start.y
    const now = Date.now()
    if (g.moved < 12 && now - g.downAt < 400) {
      if (now - lastTap.current < 300) {
        lastTap.current = 0
        const point = { x: e.clientX, y: e.clientY }
        zoomAt(view.current.scale > MIN_SCALE ? MIN_SCALE : TAP_SCALE, point, point)
      } else lastTap.current = now
      return
    }
    if (view.current.scale === MIN_SCALE && Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dx) > Math.abs(dy) * 2) onSwipe(dx < 0 ? 1 : -1)
  }
  return <div ref={stage} className="viewer-zoom" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
    {src && <img ref={image} src={src} alt={alt} draggable={false} />}
  </div>
}

/** Text attachment in a scrollable page; horizontal swipes still navigate. */
function TextPage({ blob, onSwipe }: { blob: Blob; onSwipe: (direction: -1 | 1) => void }) {
  const { text, error } = useTextContent(blob)
  const start = useRef<Point | null>(null)
  return <div className="viewer-text" onPointerDown={e => { start.current = { x: e.clientX, y: e.clientY } }} onPointerUp={e => {
    const from = start.current
    start.current = null
    if (!from) return
    const dx = e.clientX - from.x
    if (Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dx) > Math.abs(e.clientY - from.y) * 2) onSwipe(dx < 0 ? 1 : -1)
  }}>
    {error ? <p role="alert">{error}</p> : <pre>{text}</pre>}
  </div>
}

function StripThumb({ file, current, onOpen }: { file: FileRecord; current: boolean; onOpen: () => void }) {
  const url = useObjectUrl(isImage(file) ? file.data : undefined)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (current) button.current?.scrollIntoView?.({ inline: 'center', block: 'nearest' }) }, [current])
  const label = (file.name.split('.').pop() || '?').slice(0, 5).toUpperCase()
  return <button ref={button} type="button" className={current ? 'current' : ''} aria-label={`预览 ${file.name}`} aria-current={current || undefined} onClick={onOpen}>
    {url ? <img src={url} alt="" draggable={false} /> : <span>{label}</span>}
  </button>
}

/** Full-screen viewer over every attachment of the note: swipe or use arrows to move between items. */
export default function AttachmentViewer({ files, index, onNavigate, onClose, onOpenExternal }: AttachmentViewerProps) {
  const file = files[index]
  const url = useObjectUrl(file && isImage(file) ? file.data : undefined)

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') onNavigate((index + 1) % files.length)
      else if (e.key === 'ArrowLeft') onNavigate((index - 1 + files.length) % files.length)
      else if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [files.length, index, onNavigate, onClose])

  if (!file) return null
  const go = (direction: -1 | 1) => onNavigate((index + direction + files.length) % files.length)
  const image = isImage(file)
  const text = isText(file)
  return <div className="viewer" role="dialog" aria-modal="true" aria-label="附件预览">
    <div className="viewer-bar">
      <button type="button" className="viewer-close" aria-label="关闭预览" onClick={onClose}>✕</button>
      <span className="viewer-count">{index + 1} / {files.length}</span>
      <span className="viewer-name" title={file.name}>{file.name}</span>
    </div>
    <div className="viewer-stage">
      {image && <ZoomableImage key={file.id} src={url} alt={file.name} onSwipe={go} />}
      {text && <TextPage key={file.id} blob={file.data} onSwipe={go} />}
      {!image && !text && <div className="viewer-unsupported">
        <p>PDF 等文件需要在阅读器中打开。</p>
        <button type="button" className="btn btn-primary" onClick={() => onOpenExternal(file)}>其他应用打开</button>
      </div>}
      {files.length > 1 && <>
        <button type="button" className="viewer-arrow viewer-prev" aria-label="上一个" onClick={() => go(-1)}>‹</button>
        <button type="button" className="viewer-arrow viewer-next" aria-label="下一个" onClick={() => go(1)}>›</button>
      </>}
    </div>
    <div className="viewer-strip">
      {files.map((item, position) => <StripThumb key={item.id} file={item} current={position === index} onOpen={() => onNavigate(position)} />)}
    </div>
  </div>
}
