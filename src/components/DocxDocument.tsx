import { useEffect, useRef, useState } from 'react'
import { useSwipe } from './ZoomableImage'

const OPTIONS = {
  className: 'docx',
  inWrapper: false,
  // Follow the screen width instead of the paper width, so text stays readable on a phone.
  ignoreWidth: true,
  ignoreHeight: true,
  breakPages: false,
  experimental: true,
  useBase64URL: true,
  renderHeaders: false,
  renderFooters: false,
  // Embedded HTML chunks would be scripts by another name.
  renderAltChunks: false,
  renderChanges: false,
  renderComments: false,
}

/** Drops the paper margins and the fixed page box, so the text flows across the screen. */
function fitToWidth(root: HTMLElement) {
  root.querySelectorAll('section').forEach(section => {
    const style = (section as HTMLElement).style
    style.width = 'auto'
    style.height = 'auto'
    style.minHeight = '0'
    style.padding = '12px'
    style.margin = '0'
    style.boxShadow = 'none'
    // The section is a column of flexible blocks; without this they keep the width of their widest picture.
    section.querySelectorAll(':scope > *').forEach(block => { if (block instanceof HTMLElement) block.style.minWidth = '0' })
  })
  // Pictures arrive in a frame sized as on paper; the frame may shrink too, and the picture follows it.
  root.querySelectorAll('img').forEach(image => {
    const frame = image.parentElement as HTMLElement | null
    if (frame && frame !== image.closest('p') && /inline-block/.test(frame.style.display)) {
      frame.style.maxWidth = '100%'
      frame.style.height = 'auto'
    }
  })
  // A table wider than the screen keeps its columns and scrolls sideways instead of being cut off.
  root.querySelectorAll('table').forEach(table => {
    const scroller = document.createElement('div')
    scroller.className = 'viewer-docx-scroll'
    table.replaceWith(scroller)
    scroller.append(table)
  })
}

/** True for a drag that begins on a table which does not fit the screen and so scrolls sideways. */
const onScrollableTable = (target: EventTarget | null) => {
  const scroller = (target as Element | null)?.closest?.('.viewer-docx-scroll')
  return !!scroller && scroller.scrollWidth > scroller.clientWidth + 1
}

/** Keeps only what reading needs, so nothing inside a document can run code or navigate away. */
function harden(root: HTMLElement) {
  root.querySelectorAll('script, iframe, object, embed, form, base, meta, link').forEach(node => node.remove())
  root.querySelectorAll('*').forEach(element => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase()
      const value = attribute.value.trim()
      let safe = !name.startsWith('on') && name !== 'href' && name !== 'srcdoc' && name !== 'action' && name !== 'srcset'
      if (name === 'src') safe = /^data:image\//i.test(value)
      // Styles carry the formatting; only the rare external url(...) is dropped.
      if (name === 'style') safe = !/url\s*\(/i.test(value)
      if (!safe) element.removeAttribute(attribute.name)
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.disabled = true
  })
}

function describeDocxError(error: unknown): string {
  const message = (error as { message?: string } | null)?.message || ''
  if (error instanceof SyntaxError || message.includes('Unexpected token') || message.includes('Cannot use import statement')) {
    return '手机系统内置的浏览器内核版本过低，无法在应用内预览 Word 文档。可以点“其他应用打开”，或者先更新手机的 Android System WebView 再试。'
  }
  return `无法预览这个 Word 文档：${message || '文件可能已损坏，或不是 .docx 格式'}。可以点“其他应用打开”。`
}

export interface DocxDocumentProps {
  blob: Blob
  onSwipe: (direction: -1 | 1) => void
  onOpenExternal: () => void
}

/** A .docx rendered as flowing HTML, equations included; the library is only loaded when first needed. */
export default function DocxDocument({ blob, onSwipe, onOpenExternal }: DocxDocumentProps) {
  const host = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [error, setError] = useState('')
  const swipe = useSwipe(onSwipe, onScrollableTable)

  useEffect(() => {
    let cancelled = false
    setState('loading'); setError('')
    void (async () => {
      const { renderAsync } = await import('docx-preview')
      const container = document.createElement('div')
      await renderAsync(new Uint8Array(await blob.arrayBuffer()), container, undefined, OPTIONS)
      fitToWidth(container)
      harden(container)
      if (cancelled) return
      host.current?.replaceChildren(container)
      setState('ready')
    })().catch(reason => {
      if (!cancelled) { setError(describeDocxError(reason)); setState('failed') }
    })
    return () => { cancelled = true; host.current?.replaceChildren() }
  }, [blob])

  return <div className="viewer-docx" {...swipe}>
    <div ref={host} className="viewer-docx-body" />
    {state !== 'ready' && (state === 'loading'
      ? <div className="viewer-message" role="status">正在打开 Word 文档…</div>
      : <div className="viewer-message viewer-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-primary" onClick={onOpenExternal}>其他应用打开</button>
      </div>)}
  </div>
}
