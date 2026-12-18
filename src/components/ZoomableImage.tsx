import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

type Point = { x: number; y: number }
type Transform = { scale: number; x: number; y: number }
const MIN_SCALE = 1
const MAX_SCALE = 6
const TAP_SCALE = 2.5
export const SWIPE_DISTANCE = 56
const clampScale = (scale: number) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale))

/** True when the movement from `from` to `to` is a clearly horizontal, long-enough swipe. */
export const isHorizontalSwipe = (from: Point, to: Point) =>
  Math.abs(to.x - from.x) > SWIPE_DISTANCE && Math.abs(to.x - from.x) > Math.abs(to.y - from.y) * 2

/**
 * For pages that scroll natively (touch-action: pan-y): a horizontal swipe still navigates.
 * A drag that begins where `scrollsSideways` says true belongs to that element, e.g. a wide table.
 */
export function useSwipe(onSwipe: (direction: -1 | 1) => void, scrollsSideways: (target: EventTarget | null) => boolean = () => false) {
  const start = useRef<Point | null>(null)
  const inside = useRef(false)
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      start.current = { x: e.clientX, y: e.clientY }
      inside.current = scrollsSideways(e.target)
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const from = start.current
      const scrollable = inside.current
      start.current = null
      inside.current = false
      if (scrollable || !from || !isHorizontalSwipe(from, { x: e.clientX, y: e.clientY })) return
      onSwipe(e.clientX < from.x ? 1 : -1)
    },
  }
}

export interface ZoomableImageProps {
  /** The single element to zoom and pan, e.g. an <img> or <canvas>; it must be the only child. */
  children: ReactNode
  onSwipe: (direction: -1 | 1) => void
  /** Reports the scale each time a gesture ends, so the content can be re-rendered sharper. */
  onZoomSettled?: (scale: number) => void
  onStageSize?: (size: { width: number; height: number }) => void
}

/** Pinch zoom, pan, double-tap zoom and swipe-to-navigate when not zoomed, around one centred element. */
export default function ZoomableImage({ children, onSwipe, onZoomSettled, onStageSize }: ZoomableImageProps) {
  const stage = useRef<HTMLDivElement>(null)
  const view = useRef<Transform>({ scale: MIN_SCALE, x: 0, y: 0 })
  const pointers = useRef(new Map<number, Point>())
  const gesture = useRef({ scale: MIN_SCALE, x: 0, y: 0, distance: 0, origin: { x: 0, y: 0 }, start: { x: 0, y: 0 }, downAt: 0, moved: 0 })
  const lastTap = useRef(0)

  useEffect(() => {
    const element = stage.current
    if (!element || !onStageSize) return
    const report = () => {
      if (element.clientWidth > 0 && element.clientHeight > 0) onStageSize({ width: element.clientWidth, height: element.clientHeight })
    }
    report()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', report)
      return () => window.removeEventListener('resize', report)
    }
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [onStageSize])

  function content() { return stage.current?.firstElementChild as HTMLElement | null }
  function limits(scale: number) {
    const box = stage.current, item = content()
    if (!box || !item) return { maxX: 0, maxY: 0 }
    return {
      maxX: Math.max(0, item.offsetWidth * scale / 2 - box.clientWidth / 2),
      maxY: Math.max(0, item.offsetHeight * scale / 2 - box.clientHeight / 2),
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
    const item = content()
    // The content is centred in the stage, so the stage centre is the transform origin.
    if (item) item.style.transform = `translate(${view.current.x}px, ${view.current.y}px) scale(${view.current.scale})`
  }
  /** Keeps the content point under `from` (client coordinates) under `to`, zooming away from `base`. */
  function zoomAt(requested: number, base: Transform, from: Point, to: Point) {
    const box = stage.current
    if (!box) return
    const scale = clampScale(requested)
    // Already at the limit: pinching further must not drag the content around.
    if (scale === base.scale) return
    const rect = box.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const qx = (from.x - centerX - base.x) / base.scale
    const qy = (from.y - centerY - base.y) / base.scale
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
      // Zoom away from where the gesture began: limits hit on the way would otherwise make the content slip.
      if (g.distance > 0) zoomAt(g.scale * distance / g.distance, { scale: g.scale, x: g.x, y: g.y }, g.origin, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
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
        zoomAt(view.current.scale > MIN_SCALE ? MIN_SCALE : TAP_SCALE, view.current, point, point)
        onZoomSettled?.(view.current.scale)
      } else lastTap.current = now
      return
    }
    if (view.current.scale === MIN_SCALE && Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dx) > Math.abs(dy) * 2) onSwipe(dx < 0 ? 1 : -1)
    else onZoomSettled?.(view.current.scale)
  }
  return <div ref={stage} className="viewer-zoom" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
    {children}
  </div>
}
