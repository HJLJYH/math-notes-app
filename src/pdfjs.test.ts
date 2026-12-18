import { afterEach, describe, expect, it, vi } from 'vitest'
import { describePdfError, engineVersion, openPdf, WORKER_START_TIMEOUT } from './pdfjs'

const mocks = vi.hoisted(() => ({ getDocument: vi.fn() }))
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {}, getDocument: mocks.getDocument }))
const data = new ArrayBuffer(8)
const pdf = { numPages: 3 } as never
const task = (outcome: 'resolve' | 'reject' | 'hang') => ({
  destroy: vi.fn(),
  promise: outcome === 'resolve' ? Promise.resolve(pdf) : outcome === 'reject' ? Promise.reject(new Error('Worker was destroyed')) : new Promise(() => {}),
})
const workerModule = vi.fn(async () => ({ WorkerMessageHandler: 'handler' }))
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker })

describe('PDF loading', () => {
  it('parses in the worker and points PDF.js at the assets shipped next to the app', async () => {
    mocks.getDocument.mockReturnValueOnce(task('resolve'))
    expect(await openPdf(data)).toEqual({ pdf, mode: 'worker' })
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    const [options] = mocks.getDocument.mock.calls[0]
    expect(options).toMatchObject({ data, cMapPacked: true, useWorkerFetch: false, isEvalSupported: false, enableXfa: false })
    expect(String(options.cMapUrl)).toMatch(/\/pdfjs\/cmaps\/$/)
    expect(String(options.standardFontDataUrl)).toMatch(/\/pdfjs\/standard_fonts\/$/)
  })
  it('falls back to the main thread when the device gives PDF.js no usable worker', async () => {
    const first = task('reject')
    mocks.getDocument.mockReturnValueOnce(first).mockReturnValueOnce(task('resolve'))
    expect(await openPdf(data, { loadWorkerModule: workerModule })).toEqual({ pdf, mode: 'main-thread' })
    expect(first.destroy).toHaveBeenCalledTimes(1)
    expect(workerModule).toHaveBeenCalledWith(expect.stringMatching(/\/pdf\.worker\.min\.js$/))
    expect((globalThis as { pdfjsWorker?: { WorkerMessageHandler?: unknown } }).pdfjsWorker?.WorkerMessageHandler).toBe('handler')
    expect(mocks.getDocument).toHaveBeenCalledTimes(2)
  })
  it('gives up on a worker that never answers instead of waiting forever', async () => {
    vi.useFakeTimers()
    mocks.getDocument.mockReturnValueOnce(task('hang')).mockReturnValueOnce(task('resolve'))
    const pending = openPdf(data, { loadWorkerModule: workerModule })
    await vi.advanceTimersByTimeAsync(WORKER_START_TIMEOUT + 1)
    expect(await pending).toMatchObject({ mode: 'main-thread' })
  })
  it('does not retry documents that are broken or protected', async () => {
    const encrypted = task('resolve')
    encrypted.promise = Promise.reject(Object.assign(new Error('encrypted'), { name: 'PasswordException' }))
    mocks.getDocument.mockReturnValueOnce(encrypted)
    await expect(openPdf(data, { loadWorkerModule: workerModule })).rejects.toMatchObject({ name: 'PasswordException' })
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)
    expect(workerModule).not.toHaveBeenCalled()
    expect(encrypted.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('PDF error messages', () => {
  it('names the common causes in plain words', () => {
    expect(describePdfError({ name: 'PasswordException' })).toContain('打开密码')
    expect(describePdfError({ name: 'InvalidPDFException' })).toContain('不是有效的 PDF')
    expect(describePdfError(new SyntaxError('Unexpected token .'))).toContain('内核版本过低')
    expect(describePdfError(new Error('Cannot use import statement outside a module'))).toContain('内核版本过低')
    expect(describePdfError(new Error('boom'))).toContain('boom')
  })
  it('reports the engine version to show next to errors from an old WebView', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 10) Chrome/83.0.4103.106 Mobile Safari/537.36')
    expect(engineVersion()).toBe('Chrome 83')
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('something else')
    expect(engineVersion()).toBe('未知版本')
  })
})
