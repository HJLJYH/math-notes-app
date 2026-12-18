import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { describePdfError, engineVersion, openPdf } from '../pdfjs'
import ZoomableImage from './ZoomableImage'

export interface PdfNavigation {
  /** Turns to the neighbouring page, or reports the edge to the viewer. */
  move: (direction: -1 | 1) => void
  jump: (page: number) => void
}
export interface PageInfo { page: number; pages: number }

export interface PdfDocumentProps {
  blob: Blob
  label: string
  /** Called when a page turn runs past the first or last page, so the viewer moves to the next attachment. */
  onLeave: (direction: -1 | 1) => void
  register: (navigation: PdfNavigation | null) => void
  onPageChange: (info: PageInfo | null) => void
  onOpenExternal: () => void
}

/** Upper bound for one rendered page, so zooming into a large page cannot exhaust memory. */
const MAX_PIXELS = 8_000_000
/** Extra resolution to draw with once the reader has zoomed in: none, double or triple. */
const resolutionBoost = (scale: number) => scale <= 1.5 ? 1 : scale <= 2.25 ? 2 : 3

/** One page drawn on a canvas at screen resolution, re-rendered sharper after the reader zooms in. */
function PdfPage({ pdf, number, label, onSwipe }: { pdf: PDFDocumentProxy; number: number; label: string; onSwipe: (direction: -1 | 1) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const shown = useRef(false)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [boost, setBoost] = useState(1)

  useEffect(() => {
    if (!size) return
    let cancelled = false
    let task: RenderTask | undefined
    setError('')
    setState(shown.current ? 'ready' : 'loading')
    void (async () => {
      const page: PDFPageProxy = await pdf.getPage(number)
      if (cancelled) return
      const base = page.getViewport({ scale: 1 })
      const fit = Math.min(size.width / base.width, size.height / base.height)
      let scale = fit * Math.min(window.devicePixelRatio || 1, 2) * boost
      if (base.width * base.height * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (base.width * base.height))
      const viewport = page.getViewport({ scale: Math.max(scale, fit) })
      // Draw off-screen first: the previous picture stays visible until the new one is complete.
      const buffer = document.createElement('canvas')
      buffer.width = Math.ceil(viewport.width)
      buffer.height = Math.ceil(viewport.height)
      const context = buffer.getContext('2d')
      if (!context) throw new Error('当前系统不支持画布显示')
      task = page.render({ canvasContext: context, viewport })
      if (cancelled) return
      await task.promise
      const target = canvas.current
      if (cancelled || !target) return
      target.width = buffer.width
      target.height = buffer.height
      target.style.width = `${base.width * fit}px`
      target.style.height = `${base.height * fit}px`
      target.getContext('2d')?.drawImage(buffer, 0, 0)
      shown.current = true
      setState('ready')
    })().catch(reason => {
      if (cancelled || (reason as { name?: string } | null)?.name === 'RenderingCancelledException') return
      // A sharper re-render failing is invisible: keep the picture already on screen.
      if (!shown.current) { setError(describePdfError(reason)); setState('failed') }
    })
    return () => {
      cancelled = true
      try { task?.cancel() } catch { /* finished or not started */ }
    }
  }, [pdf, number, size, boost, attempt])

  return <>
    <ZoomableImage onSwipe={onSwipe} onStageSize={setSize} onZoomSettled={scale => setBoost(resolutionBoost(scale))}>
      <canvas ref={canvas} className={state === 'ready' ? 'viewer-canvas' : 'viewer-canvas is-hidden'}
        role="img" aria-label={`${label} 第 ${number} 页`} />
    </ZoomableImage>
    {state === 'loading' && <div className="viewer-message" role="status">正在显示第 {number} 页…</div>}
    {state === 'failed' && <div className="viewer-message viewer-error" role="alert">
      <p>{error}</p>
      <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>重试</button>
    </div>}
  </>
}

/** A whole PDF: pages are turned by swiping or with the viewer arrows, and a page slider allows jumping. */
export default function PdfDocument({ blob, label, onLeave, register, onPageChange, onOpenExternal }: PdfDocumentProps) {
  const [attempt, setAttempt] = useState(0)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [failure, setFailure] = useState('')
  const [page, setPage] = useState(1)
  const latest = useRef({ page, pages: 0, onLeave })
  latest.current = { page, pages: pdf?.numPages || 0, onLeave }
  const parent = useRef({ register, onPageChange })
  parent.current = { register, onPageChange }

  useEffect(() => {
    let active = true
    let opened: PDFDocumentProxy | null = null
    setPdf(null); setFailure(''); setPage(1)
    void (async () => {
      try {
        const { pdf: document } = await openPdf(await blob.arrayBuffer())
        if (active) { opened = document; setPdf(document) } else void document.destroy()
      } catch (error) {
        if (active) setFailure(describePdfError(error))
      }
    })()
    return () => {
      active = false
      parent.current.register(null)
      parent.current.onPageChange(null)
      if (opened) void opened.destroy()
    }
  }, [blob, attempt])

  const move = (direction: -1 | 1) => {
    const { page: current, pages } = latest.current
    if (current + direction < 1 || current + direction > pages) latest.current.onLeave(direction)
    else setPage(current + direction)
  }

  useEffect(() => {
    if (!pdf) return
    const navigation: PdfNavigation = { move, jump: target => setPage(Math.min(Math.max(1, target), Math.max(1, latest.current.pages))) }
    parent.current.register(navigation)
    // Parsing the neighbouring pages ahead makes turning them immediate.
    for (const next of [page - 1, page + 1]) if (next >= 1 && next <= pdf.numPages) void pdf.getPage(next).catch(() => {})
    parent.current.onPageChange({ page, pages: pdf.numPages })
    return () => parent.current.register(null)
  }, [pdf, page])

  if (failure) return <div className="viewer-unsupported" role="alert">
    <p>{failure}</p>
    <small>内核版本：{engineVersion()}</small>
    <div>
      <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>重试</button>
      {' '}
      <button type="button" className="btn btn-primary" onClick={onOpenExternal}>其他应用打开</button>
    </div>
  </div>
  if (!pdf) return <div className="viewer-message" role="status">正在打开 PDF…</div>
  return <PdfPage key={page} pdf={pdf} number={page} label={label} onSwipe={move} />
}
