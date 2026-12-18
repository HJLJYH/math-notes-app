import { useCallback, useEffect, useRef, useState } from 'react'
import { FileRecord } from '../database'
import { isImage, isLegacyWord, isPdf, isText, isWord, useObjectUrl, useTextContent } from '../preview'
import DocxDocument from './DocxDocument'
import PdfDocument, { PageInfo, PdfNavigation } from './PdfDocument'
import ZoomableImage, { useSwipe } from './ZoomableImage'

export interface AttachmentViewerProps {
  files: FileRecord[]
  index: number
  onNavigate: (index: number) => void
  onClose: () => void
  onOpenExternal: (file: FileRecord) => void
}

/** Text attachment in a scrollable page; horizontal swipes still navigate. */
function TextPage({ blob, onSwipe }: { blob: Blob; onSwipe: (direction: -1 | 1) => void }) {
  const { text, error } = useTextContent(blob)
  const swipe = useSwipe(onSwipe)
  return <div className="viewer-text" {...swipe}>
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

/**
 * Full-screen viewer over every attachment of the note: swipe or use arrows to move
 * between items, and between the pages of a PDF before moving on to the next item.
 */
export default function AttachmentViewer({ files, index, onNavigate, onClose, onOpenExternal }: AttachmentViewerProps) {
  const file = files[index]
  const url = useObjectUrl(file && isImage(file) ? file.data : undefined)
  const pdfNav = useRef<PdfNavigation | null>(null)
  const [pages, setPages] = useState<PageInfo | null>(null)

  const registerPdf = useCallback((navigation: PdfNavigation | null) => { pdfNav.current = navigation; if (!navigation) setPages(null) }, [])
  const reportPages = useCallback((info: PageInfo | null) => setPages(info), [])

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [])

  const go = (direction: -1 | 1) => onNavigate((index + direction + files.length) % files.length)
  /** Inside a PDF each step is a page; elsewhere it is the next attachment. */
  const step = (direction: -1 | 1) => {
    const navigation = pdfNav.current
    if (navigation) navigation.move(direction)
    else go(direction)
  }
  const stepRef = useRef(step)
  stepRef.current = step
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') stepRef.current(1)
      else if (e.key === 'ArrowLeft') stepRef.current(-1)
      else if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (!file) return null
  const image = isImage(file)
  const pdf = isPdf(file)
  const word = isWord(file)
  const text = isText(file)
  const many = files.length > 1 || (pages?.pages || 0) > 1
  return <div className="viewer" role="dialog" aria-modal="true" aria-label="附件预览">
    <div className="viewer-bar">
      <button type="button" className="viewer-close" aria-label="关闭预览" onClick={onClose}>✕</button>
      <span className="viewer-count">{index + 1} / {files.length}</span>
      <span className="viewer-name" title={file.name}>{file.name}</span>
    </div>
    {pages && <div className="viewer-pages">
      <span>第 {pages.page} / {pages.pages} 页</span>
      <input type="range" aria-label="PDF 页码" min={1} max={Math.max(1, pages.pages)} value={pages.page}
        onChange={e => pdfNav.current?.jump(Number(e.target.value))} />
    </div>}
    <div className="viewer-stage">
      {image && <ZoomableImage key={file.id} onSwipe={go}>{url && <img src={url} alt={file.name} draggable={false} />}</ZoomableImage>}
      {pdf && <PdfDocument key={file.id} blob={file.data} label={file.name} onLeave={go} register={registerPdf}
        onPageChange={reportPages} onOpenExternal={() => onOpenExternal(file)} />}
      {word && <DocxDocument key={file.id} blob={file.data} onSwipe={go} onOpenExternal={() => onOpenExternal(file)} />}
      {text && <TextPage key={file.id} blob={file.data} onSwipe={go} />}
      {!image && !pdf && !word && !text && <div className="viewer-unsupported">
        <p>{isLegacyWord(file)
          ? '旧版 .doc 格式暂时无法在应用内预览。可以用 Word 或 WPS 打开后“另存为 .docx”，再上传就能预览。'
          : '这种文件需要在其他应用中打开。'}</p>
        <button type="button" className="btn btn-primary" onClick={() => onOpenExternal(file)}>其他应用打开</button>
      </div>}
      {many && <>
        <button type="button" className="viewer-arrow viewer-prev" aria-label="上一个" onClick={() => step(-1)}>‹</button>
        <button type="button" className="viewer-arrow viewer-next" aria-label="下一个" onClick={() => step(1)}>›</button>
      </>}
    </div>
    <div className="viewer-strip">
      {files.map((item, position) => <StripThumb key={item.id} file={item} current={position === index} onOpen={() => onNavigate(position)} />)}
    </div>
  </div>
}
