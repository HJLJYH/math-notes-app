import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api'

type PdfLibrary = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
type PdfOptions = Partial<DocumentInitParameters>

export type PdfLoadMode = 'worker' | 'main-thread'
/** How long the worker may take to hand back the first document before we give up on it. */
export const WORKER_START_TIMEOUT = 15_000

let library: Promise<PdfLibrary> | null = null
const assetUrl = (path: string) => new URL(path, document.baseURI).href

async function loadLibrary(): Promise<PdfLibrary> {
  const pdfjs = await (library ??= import('pdfjs-dist/legacy/build/pdf.mjs'))
  pdfjs.GlobalWorkerOptions.workerSrc = assetUrl('pdf.worker.min.js')
  return pdfjs
}

export const documentOptions = (): PdfOptions => ({
  cMapUrl: assetUrl('pdfjs/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: assetUrl('pdfjs/standard_fonts/'),
  // Load CMaps and fonts on the main thread: that works on every host the app runs
  // from, while worker-side fetches depend on how each host serves cross-context requests.
  useWorkerFetch: false,
  // Never let a document's fonts turn into executable code.
  isEvalSupported: false,
  enableXfa: false,
  verbosity: 0,
})

/** Errors about the document itself: retrying on another thread cannot help. */
const DOCUMENT_ERRORS = ['PasswordException', 'InvalidPDFException', 'MissingPDFException', 'UnexpectedResponseException']
const isDocumentError = (error: unknown) => DOCUMENT_ERRORS.includes((error as { name?: string } | null)?.name || '')

/** Loads the worker module; replaceable in tests, where the real one would fetch a URL. */
export type WorkerModuleLoader = (url: string) => Promise<{ WorkerMessageHandler?: unknown }>
export interface PdfDependencies { loadWorkerModule?: WorkerModuleLoader }
const loadWorkerModule: WorkerModuleLoader = url => import(/* @vite-ignore */ url) as Promise<{ WorkerMessageHandler?: unknown }>

/** Once the worker module's handler is on the main thread, PDF.js switches to its loopback "fake worker". */
async function useMainThreadWorker(load: WorkerModuleLoader) {
  const worker = await load(assetUrl('pdf.worker.min.js'))
  if (!worker.WorkerMessageHandler) throw new Error('PDF worker module could not be loaded')
  Object.assign(globalThis, { pdfjsWorker: worker })
}

/**
 * Opens a PDF with PDF.js in its worker when the device allows one, otherwise on
 * the main thread. The library itself is only downloaded when a PDF is first opened.
 */
export async function openPdf(data: ArrayBuffer, { loadWorkerModule: loadWorker = loadWorkerModule }: PdfDependencies = {}) {
  const pdfjs = await loadLibrary()
  let task: PDFDocumentLoadingTask | undefined
  try {
    const pdf = await new Promise<PDFDocumentProxy>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PDF worker did not start')), WORKER_START_TIMEOUT)
      task = pdfjs.getDocument({ data, ...documentOptions() })
      task.promise.then(
        document => { clearTimeout(timer); resolve(document) },
        error => { clearTimeout(timer); reject(error) },
      )
    })
    return { pdf, mode: 'worker' }
  } catch (error) {
    void task?.destroy()
    if (isDocumentError(error)) throw error
    // No usable worker on this device (module workers refused, script not served, ...).
    await useMainThreadWorker(loadWorker)
    return { pdf: await pdfjs.getDocument({ data, ...documentOptions() }).promise, mode: 'main-thread' }
  }
}

/** The Chromium major version of the WebView, to show next to errors that come from an old one. */
export function engineVersion(): string {
  const tag = navigator.userAgent.split(' ').find(part => part.startsWith('Chrome/'))
  return tag ? `Chrome ${tag.slice('Chrome/'.length).split('.')[0]}` : '未知版本'
}

export function describePdfError(error: unknown): string {
  const named = error as { name?: string; message?: string } | null
  if (named?.name === 'PasswordException') return '这个 PDF 设置了打开密码，无法在应用内预览。'
  if (named?.name === 'InvalidPDFException') return '这不是有效的 PDF 文件，或者文件已经损坏。'
  // The library uses syntax that the WebView cannot parse: its code is too old for PDF preview.
  const message = named?.message || ''
  const unreadable = named instanceof SyntaxError || message.includes('Unexpected token') || message.includes('Cannot use import statement')
  if (unreadable) return '手机系统内置的浏览器内核版本过低，无法在应用内预览 PDF。可以点“其他应用打开”，或者先更新手机的 Android System WebView 再试。'
  return `PDF 打开失败：${message || '未知错误'}。可以点“其他应用打开”。`
}
