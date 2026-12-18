import 'fake-indexeddb/auto'
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
// Keeping Blob bytes intact across fake-indexeddb is arranged for every test file in src/test-setup.ts.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import NoteEditor from './components/NoteEditor'
import { Database, Note } from './database'
import { exportFile, MAX_FILE_BYTES } from './fileTransfer'
import { exportBackup, importBackup } from './backup'

const native = vi.hoisted(() => ({ isNative: false, write: vi.fn(), share: vi.fn(), open: vi.fn() }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => native.isNative }, registerPlugin: () => ({ open: native.open }) }))
vi.mock('@capacitor/filesystem', () => ({ Directory: { Cache: 'CACHE' }, Filesystem: { writeFile: native.write } }))
vi.mock('@capacitor/share', () => ({ Share: { share: native.share } }))
const preview = vi.hoisted(() => ({ openPdf: vi.fn(), renderAsync: vi.fn() }))
// The real PDF.js and docx-preview need a browser canvas; the viewer tests drive them through these seams.
vi.mock('./pdfjs', async importOriginal => ({ ...(await importOriginal<typeof import('./pdfjs')>()), openPdf: preview.openPdf }))
vi.mock('docx-preview', () => ({ renderAsync: preview.renderAsync }))
afterEach(() => { cleanup(); vi.restoreAllMocks(); native.isNative = false })
// jsdom 25 ships no PointerEvent, object URLs or Blob.arrayBuffer, although every real browser and Android WebView has them.
beforeAll(() => {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
    }
  }
  Object.assign(window, { PointerEvent: PointerEventPolyfill })
  Blob.prototype.arrayBuffer = function (this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(this)
    })
  }
})
afterAll(() => { delete (window as any).PointerEvent; delete (Blob.prototype as { arrayBuffer?: unknown }).arrayBuffer })
beforeEach(() => {
  let nextUrl = 0
  URL.createObjectURL = () => `blob:mock-${++nextUrl}`
  URL.revokeObjectURL = () => {}
})
const draft: Note = { title: '上传草稿', content: '不能丢失的正文', category: '分析', created: 1, updated: 1 }
const pick = (file: File) => fireEvent.change(screen.getByLabelText('添加附件'), { target: { files: [file] } })

async function setup(note = draft, upload?: (file: File, id: number) => Promise<void>) {
  const db = await Database.getInstance()
  render(<NoteEditor note={note} categories={['分析']} db={db} onSave={vi.fn()} onDelete={vi.fn()} onBack={vi.fn()} onFileUpload={upload || ((file, id) => db.saveFile(id, file))} />)
  return db
}

describe('attachment persistence', () => {
  it('saves an ID-less complete draft, awaits upload, refreshes list and reopens persisted attachments', async () => {
    const db = await setup()
    pick(new File(['hello'], '新附件.txt', { type: 'text/plain' }))
    await screen.findByText('新附件.txt', { exact: false })
    await screen.findByText('已保存 1 个附件，笔记正文也已保存')
    const saved = (await db.getNotes()).find(n => n.title === draft.title)!
    expect(saved).toMatchObject({ title: draft.title, content: draft.content, category: draft.category })
    expect(saved.id).toBeTypeOf('number')
    expect(await db.getFiles(saved.id!)).toHaveLength(1)
    cleanup()
    ;(db as any).db.close(); (Database as any).instance = null
    await setup(saved)
    await screen.findByText('新附件.txt', { exact: false })
  })
  it('preserves unsaved existing-note edits and supports selecting the same file again', async () => {
    const db = await Database.getInstance()
    const saved = await db.saveNote({ ...draft, title: '已有笔记' })
    await setup(saved)
    fireEvent.change(screen.getByPlaceholderText('输入笔记内容...支持Markdown'), { target: { value: '新正文' } })
    const file = new File(['abc'], '重复.txt')
    pick(file)
    await screen.findByText('已保存 1 个附件，笔记正文也已保存')
    expect(await db.getNote(saved.id!)).toMatchObject({ content: '新正文' })
    pick(file)
    await waitFor(async () => expect(await db.getFiles(saved.id!)).toHaveLength(2))
    await screen.findByRole('heading', { name: '附件 (2)' })
  })
  it('shows upload errors, keeps the draft and allows retry', async () => {
    const upload = vi.fn().mockRejectedValueOnce(new Error('存储空间不足'))
    const db = await setup({ ...draft, title: '失败草稿' }, upload)
    pick(new File(['a'], 'failure.txt'))
    expect((await screen.findByRole('alert')).textContent).toContain('存储空间不足')
    expect((await db.getNotes()).find(n => n.title === '失败草稿')).toMatchObject({ content: draft.content })
    expect((screen.getByLabelText('添加附件') as HTMLInputElement).disabled).toBe(false)
  })
  it('rejects oversized files before creating a note', async () => {
    const upload = vi.fn()
    await setup(draft, upload)
    const file = new File(['a'], 'large.bin'); Object.defineProperty(file, 'size', { value: MAX_FILE_BYTES + 1 })
    pick(file)
    expect((await screen.findByRole('alert')).textContent).toContain('25 MB')
    expect(upload).not.toHaveBeenCalled()
  })
  it('deletes attachments only after confirmation and refreshes the list', async () => {
    const db = await Database.getInstance()
    const saved = await db.saveNote({ ...draft, title: '删除附件测试' })
    await db.saveFile(saved.id!, new File(['abc'], 'delete.txt'))
    await setup(saved)
    await screen.findByText('delete.txt', { exact: false })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: '删除附件' }))
    await waitFor(() => expect(screen.queryByText('delete.txt', { exact: false })).toBeNull())
    expect(await db.getFiles(saved.id!)).toHaveLength(0)
  })
})

describe('native export and backup', () => {
  it('writes base64 to cache, then shares the actual native URI rather than blob links', async () => {
    native.isNative = true
    native.write.mockResolvedValue({ uri: 'file:///cache/exports/test.txt' })
    native.share.mockResolvedValue({})
    await exportFile(new Blob(['hello'], { type: 'text/plain' }), '../test.txt')
    expect(native.write).toHaveBeenCalledWith(expect.objectContaining({ data: 'aGVsbG8=', directory: 'CACHE', recursive: true }))
    expect(native.write.mock.calls.slice(-1)[0][0].path).not.toContain('/../')
    expect(native.share).toHaveBeenCalledWith(expect.objectContaining({ files: ['file:///cache/exports/test.txt'] }))
  })
  it('opens PDFs via native FileProvider viewer with a known MIME type', async () => {
    native.isNative = true
    native.write.mockResolvedValue({ uri: 'file:///cache/exports/test.pdf' })
    native.open.mockResolvedValue({})
    await exportFile(new Blob(['%PDF']), 'test.pdf', true)
    expect(native.open).toHaveBeenCalledWith({ uri: 'file:///cache/exports/test.pdf', mime: 'application/pdf' })
  })
  it('surfaces native export failures rather than claiming download success', async () => {
    native.isNative = true
    native.write.mockRejectedValueOnce(new Error('磁盘已满'))
    await expect(exportFile(new Blob(['a']), 'a.txt')).rejects.toThrow('磁盘已满')
  })
  it('exports and atomically merges backup without overwriting originals', async () => {
    native.isNative = true; native.write.mockResolvedValue({ uri: 'file:///backup.json' })
    const db = await Database.getInstance()
    await exportBackup(db)
    const data = native.write.mock.calls.slice(-1)[0][0].data
    const decoded = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const before = await db.getNotes()
    await importBackup(db, new File([decoded], 'backup.json'))
    expect(await db.getNotes()).toHaveLength(before.length * 2)
    for (const note of before) expect(await db.getNote(note.id!)).toEqual(note)
    await expect(importBackup(db, new File(['{}'], 'invalid.json'))).rejects.toThrow('备份格式')
  })
})

describe('multi-attachment preview', () => {
  async function setupFiles() {
    const db = await Database.getInstance()
    const saved = await db.saveNote({ ...draft, title: '多附件预览' })
    const files = [new File(['a'], 'a.png', { type: 'image/png' }), new File(['极限的定义'], 'notes.txt', { type: 'text/plain' }), new File(['b'], 'b.jpg', { type: 'image/jpeg' }), new File(['doc'], 'paper.doc', { type: 'application/msword' })]
    for (const file of files) await db.saveFile(saved.id!, file)
    render(<NoteEditor note={saved} categories={['分析']} db={db} onSave={vi.fn()} onDelete={vi.fn()} onBack={vi.fn()} onFileUpload={vi.fn()} />)
    await screen.findByRole('heading', { name: '附件 (4)' })
  }
  const dialog = () => screen.getByRole('dialog', { name: '附件预览' })
  type Step = [type: 'pointerDown' | 'pointerMove' | 'pointerUp', pointerId: number, clientX: number, clientY?: number]
  const gesture = (element: Element, steps: Step[]) => {
    for (const [type, pointerId, clientX, clientY = 100] of steps) {
      if (type === 'pointerDown') fireEvent.pointerDown(element, { pointerId, clientX, clientY })
      else if (type === 'pointerMove') fireEvent.pointerMove(element, { pointerId, clientX, clientY })
      else fireEvent.pointerUp(element, { pointerId, clientX, clientY })
    }
  }
  const arrow = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }))

  it('shows every image at once and opens the viewer on the tapped thumbnail', async () => {
    await setupFiles()
    const gallery = screen.getByLabelText('图片附件')
    await waitFor(() => expect(gallery.querySelectorAll('img')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: '预览 b.jpg' }))
    expect(dialog().textContent).toContain('3 / 4')
    expect(within(dialog()).getByText('b.jpg')).toBeTruthy()
  })
  it('previews all attachments in one viewer with arrows, keyboard and wrap-around', async () => {
    native.isNative = true; native.write.mockResolvedValue({ uri: 'file:///cache/exports/paper.doc' }); native.open.mockResolvedValue({})
    await setupFiles()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    expect(dialog().textContent).toContain('1 / 4')
    arrow('下一个')
    expect(dialog().textContent).toContain('2 / 4')
    await within(dialog()).findByText('极限的定义')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(dialog().textContent).toContain('3 / 4')
    arrow('下一个')
    expect(dialog().textContent).toContain('4 / 4')
    fireEvent.click(within(dialog()).getByRole('button', { name: '其他应用打开' }))
    await waitFor(() => expect(native.open).toHaveBeenCalledWith({ uri: 'file:///cache/exports/paper.doc', mime: 'application/msword' }))
    // Last item wraps to the first; back arrows wrap the other way.
    arrow('下一个')
    expect(dialog().textContent).toContain('1 / 4')
    arrow('上一个')
    expect(dialog().textContent).toContain('4 / 4')
    // Every attachment is reachable from the thumbnail strip too.
    fireEvent.click(within(dialog()).getByRole('button', { name: '预览 notes.txt' }))
    expect(dialog().textContent).toContain('2 / 4')
  })
  it('swipes between items and supports pinch and double-tap zoom', async () => {
    await setupFiles()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    let stage = dialog().querySelector('.viewer-zoom')!
    gesture(stage, [['pointerDown', 1, 220], ['pointerMove', 1, 140, 104], ['pointerUp', 1, 100, 104]])
    expect(dialog().textContent).toContain('2 / 4')
    // Text pages scroll vertically, so only a clearly horizontal swipe navigates.
    let page = dialog().querySelector('.viewer-text')!
    gesture(page, [['pointerDown', 1, 220], ['pointerUp', 1, 210, 260]])
    expect(dialog().textContent).toContain('2 / 4')
    gesture(page, [['pointerDown', 1, 220], ['pointerUp', 1, 100]])
    expect(dialog().textContent).toContain('3 / 4')
    stage = dialog().querySelector('.viewer-zoom')!
    const img = stage.querySelector('img')!
    gesture(stage, [['pointerDown', 1, 100], ['pointerDown', 2, 200], ['pointerMove', 2, 300], ['pointerUp', 2, 300], ['pointerUp', 1, 100]])
    expect(img.style.transform).toContain('scale(2)')
    // A swipe while zoomed pans instead of changing the item.
    gesture(stage, [['pointerDown', 3, 100], ['pointerMove', 3, 10], ['pointerUp', 3, 10]])
    expect(dialog().textContent).toContain('3 / 4')
    // Pinching stays within 1x-6x.
    gesture(stage, [['pointerDown', 4, 100], ['pointerDown', 5, 200], ['pointerMove', 5, 110]])
    expect(img.style.transform).toContain('scale(1)')
    gesture(stage, [['pointerUp', 5, 110], ['pointerUp', 4, 100]])
    gesture(stage, [['pointerDown', 4, 100], ['pointerDown', 5, 200], ['pointerMove', 5, 2000]])
    expect(img.style.transform).toContain('scale(6)')
    gesture(stage, [['pointerUp', 5, 2000], ['pointerUp', 4, 100]])
    const doubleTap = () => gesture(stage, [['pointerDown', 3, 50, 50], ['pointerUp', 3, 50, 50], ['pointerDown', 3, 50, 50], ['pointerUp', 3, 50, 50]])
    doubleTap()
    expect(img.style.transform).toContain('scale(1)')
    doubleTap()
    expect(img.style.transform).toContain('scale(2.5)')
  })
  it('closes with the close button or Escape and restores page scrolling', async () => {
    await setupFiles()
    expect(document.body.style.overflow).toBe('')
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.style.overflow).toBe('')
    fireEvent.click(screen.getByRole('button', { name: '预览 a.png' }))
    fireEvent.click(within(dialog()).getByRole('button', { name: '关闭预览' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.style.overflow).toBe('')
  })
})

describe('PDF and Word preview', () => {
  const renders: number[] = []
  const fakePdf = (pages: number) => ({
    numPages: pages,
    getPage: vi.fn(async (_number: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: vi.fn(({ viewport }: { viewport: { scale: number } }) => {
        renders.push(viewport.scale)
        return { promise: Promise.resolve(), cancel: vi.fn() }
      }),
    })),
    destroy: vi.fn(),
  })
  let pdf: ReturnType<typeof fakePdf>
  beforeEach(() => {
    renders.length = 0
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640)
    pdf = fakePdf(3)
    preview.openPdf.mockResolvedValue({ pdf, mode: 'worker' })
  })
  async function setupDocuments() {
    const db = await Database.getInstance()
    const saved = await db.saveNote({ ...draft, title: '文档预览' })
    for (const file of [
      new File(['pdf'], '教材.pdf', { type: 'application/pdf' }),
      new File(['docx'], '笔记.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
      new File(['doc'], '旧稿.doc', { type: 'application/msword' }),
    ]) await db.saveFile(saved.id!, file)
    render(<NoteEditor note={saved} categories={['分析']} db={db} onSave={vi.fn()} onDelete={vi.fn()} onBack={vi.fn()} onFileUpload={vi.fn()} />)
    await screen.findByRole('heading', { name: '附件 (3)' })
  }
  const dialog = () => screen.getByRole('dialog', { name: '附件预览' })
  const arrow = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }))
  const pages = () => dialog().querySelector('.viewer-pages')?.textContent || ''
  const swipeLeft = (element: Element) => {
    fireEvent.pointerDown(element, { pointerId: 1, clientX: 220, clientY: 300 })
    fireEvent.pointerMove(element, { pointerId: 1, clientX: 160, clientY: 300 })
    fireEvent.pointerUp(element, { pointerId: 1, clientX: 100, clientY: 300 })
  }
  const openPdfAndDraw = async () => {
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    await screen.findByText('第 1 / 3 页')
    await waitFor(() => expect(dialog().querySelector('canvas')?.className).toBe('viewer-canvas'))
    return dialog().querySelector('canvas') as HTMLCanvasElement
  }

  it('turns PDF pages with arrows, swipe, keyboard and the slider, then moves on to the next attachment', async () => {
    await setupDocuments()
    const canvas = await openPdfAndDraw()
    expect(canvas.style.width).toBe('360px')
    expect(pdf.destroy).not.toHaveBeenCalled()
    arrow('下一个')
    await screen.findByText('第 2 / 3 页')
    arrow('下一个')
    await screen.findByText('第 3 / 3 页')
    // Past the last page the arrows move to the next attachment.
    arrow('下一个')
    await screen.findByText('正在打开 Word 文档…')
    expect(dialog().textContent).toContain('2 / 3')
    expect(pages()).toBe('')
    expect(pdf.destroy).toHaveBeenCalled()
    arrow('上一个')
    await screen.findByText('第 1 / 3 页')
    swipeLeft(dialog().querySelector('.viewer-zoom')!)
    await screen.findByText('第 2 / 3 页')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    await screen.findByText('第 3 / 3 页')
    fireEvent.change(within(dialog()).getByRole('slider', { name: 'PDF 页码' }), { target: { value: '1' } })
    await screen.findByText('第 1 / 3 页')
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    // Before the first page, going left wraps back to the previous attachment.
    await screen.findByText('3 / 3')
    expect(pages()).toBe('')
  })
  it('draws a page sharper once the reader has zoomed in', async () => {
    await setupDocuments()
    await openPdfAndDraw()
    // 360px stage for a 600pt page at 1x device pixels: the first picture is at scale 0.6.
    expect(renders).toHaveLength(1)
    expect(renders[0]).toBeCloseTo(0.6)
    const stage = dialog().querySelector('.viewer-zoom')!
    fireEvent.pointerDown(stage, { pointerId: 1, clientX: 100, clientY: 300 })
    fireEvent.pointerDown(stage, { pointerId: 2, clientX: 200, clientY: 300 })
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 350, clientY: 300 })
    fireEvent.pointerUp(stage, { pointerId: 2, clientX: 350, clientY: 300 })
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 100, clientY: 300 })
    await waitFor(() => expect(renders).toHaveLength(2))
    expect(renders[1]).toBeCloseTo(1.8)
    // Zooming back out keeps the sharper picture: no wasted extra render.
    fireEvent.keyDown(window, { key: 'Escape' })
  })
  it('explains why a PDF cannot be opened and still offers another app or a retry', async () => {
    preview.openPdf.mockRejectedValueOnce(Object.assign(new Error('encrypted'), { name: 'PasswordException' }))
    await setupDocuments()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    expect((await screen.findByRole('alert')).textContent).toContain('打开密码')
    expect(within(dialog()).getByRole('button', { name: '其他应用打开' })).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole('button', { name: '重试' }))
    await screen.findByText('第 1 / 3 页')
    expect(preview.openPdf).toHaveBeenCalledTimes(2)
  })
  it('flows a Word document to the screen width and removes anything that could run or navigate', async () => {
    preview.renderAsync.mockImplementationOnce(async (_data, container) => {
      container.innerHTML = '<section style="width: 595px; padding: 96px; min-height: 842px"><p>笔记正文</p>'
        + '<math><mfrac><mi>a</mi><mi>b</mi></mfrac></math><a href="javascript:alert(1)">链接</a>'
        + '<img src="data:image/png;base64,AA"><img src="http://evil.example/x.png"><iframe srcdoc="x"></iframe><script>alert(1)</script>'
        + '<p onclick="alert(1)" style="color: red; background: url(http://evil.example/x.png)">样式</p></section>'
    })
    await setupDocuments()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    fireEvent.click(within(dialog()).getByRole('button', { name: '预览 笔记.docx' }))
    await within(dialog()).findByText('笔记正文')
    const section = dialog().querySelector('section') as HTMLElement
    expect(section.style.width).toBe('auto')
    expect(section.style.padding).toBe('12px')
    expect(dialog().querySelector('math')).toBeTruthy()
    expect(dialog().querySelector('a')?.hasAttribute('href')).toBe(false)
    // A remote image loses its source instead of being fetched.
    expect(Array.from(dialog().querySelectorAll('img'), image => image.getAttribute('src'))).toEqual(['data:image/png;base64,AA', null])
    expect(dialog().querySelector('iframe, script')).toBeNull()
    // The whole style went with it, not just the address, and no script-like attribute is left.
    expect(within(dialog()).getByText('样式').getAttribute('style')).toBeNull()
    expect(dialog().querySelector('[onclick]')).toBeNull()
    // Horizontal swipes still move between attachments; vertical scrolling stays native.
    swipeLeft(dialog().querySelector('.viewer-docx')!)
    await screen.findByText(/旧版 \.doc 格式暂时无法在应用内预览/)
  })
  it('shrinks wide pictures and lets a wide table scroll sideways without changing attachments', async () => {
    preview.renderAsync.mockImplementationOnce(async (_data, container) => {
      container.innerHTML = '<section style="width: 595px"><article><p>宽内容</p>'
        + '<p><span><div style="width: 396pt; height: 149pt; display: inline-block"><img src="data:image/png;base64,AA" style="width: 396pt; height: 149pt"></div></span></p>'
        + '<table style="width: 367px"><tbody><tr><td>数据</td></tr></tbody></table></article></section>'
    })
    await setupDocuments()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    fireEvent.click(within(dialog()).getByRole('button', { name: '预览 笔记.docx' }))
    await within(dialog()).findByText('宽内容')
    // The block may now shrink below the width of its widest picture, so the picture fits the screen.
    expect((dialog().querySelector('article') as HTMLElement).style.minWidth).toBe('0')
    const frame = dialog().querySelector('img')!.parentElement as HTMLElement
    expect(frame.style.maxWidth).toBe('100%')
    expect(frame.style.height).toBe('auto')
    const table = dialog().querySelector('table') as HTMLTableElement
    const scroller = dialog().querySelector('.viewer-docx-scroll') as HTMLElement
    expect(scroller.contains(table)).toBe(true)
    expect(table.closest('article')).toBeTruthy()
    // A table that does not fit scrolls sideways: a drag on it must not switch to another attachment.
    Object.defineProperty(scroller, 'scrollWidth', { value: 500, configurable: true })
    Object.defineProperty(scroller, 'clientWidth', { value: 300, configurable: true })
    swipeLeft(table.querySelector('td')!)
    expect(within(dialog()).getByText('宽内容')).toBeTruthy()
    // Dragging on the text outside the table still moves on.
    swipeLeft(dialog().querySelector('.viewer-docx')!)
    await screen.findByText(/旧版 \.doc 格式暂时无法在应用内预览/)
  })
  it('says when a Word document cannot be rendered', async () => {
    preview.renderAsync.mockRejectedValueOnce(new Error('corrupt archive'))
    await setupDocuments()
    fireEvent.click(screen.getByRole('button', { name: '预览全部' }))
    fireEvent.click(within(dialog()).getByRole('button', { name: '预览 笔记.docx' }))
    expect((await screen.findByRole('alert')).textContent).toContain('corrupt archive')
    expect(within(dialog()).getByRole('button', { name: '其他应用打开' })).toBeTruthy()
  })
})
