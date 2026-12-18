import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from './App'
import NoteList from './components/NoteList'
import NoteEditor from './components/NoteEditor'
import { Database, syncedId } from './database'
// No sync service answers in tests: the app always opens its own database.

// No sync service answers in tests: the app always opens its own database.
vi.mock('./serverStore', () => ({ ServerStore: { connect: async () => null } }))
vi.mock('./components/SyncPanel', () => ({ default: () => null }))

describe('notes from the computer', () => {
  it('are shown read-only with a tag, and one can be copied into an editable note with its attachments', async () => {
    const db = await Database.getInstance()
    await db.saveNote({ title: '手机上的笔记', content: '', category: '分析', created: 1, updated: Date.now() })
    // What the sync client leaves behind after a sync.
    await db.applySynced(
      { id: syncedId(7), title: '电脑上的笔记', content: '来自电脑', category: '代数', created: 1, updated: 5, synced: { id: 7, rev: 'a'.repeat(64) } },
      [{ id: syncedId(3), noteId: syncedId(7), name: '公式.txt', type: 'text/plain', data: new Blob(['x² + y²'], { type: 'text/plain' }), synced: { id: 3, sha256: 'b'.repeat(64) } }], [])
    render(<App />)
    fireEvent.click(await screen.findByRole('heading', { name: /^电脑上的笔记/ }))
    expect((screen.getByPlaceholderText('笔记标题') as HTMLInputElement).readOnly).toBe(true)
    expect((screen.getByPlaceholderText('输入笔记内容...支持Markdown') as HTMLTextAreaElement).value).toBe('来自电脑')
    for (const name of ['保存', '删除', '删除附件']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByLabelText('添加附件')).toBeNull()
    expect(await screen.findByRole('button', { name: '预览' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '复制为本机笔记' }))
    await screen.findByDisplayValue('电脑上的笔记（副本）')
    expect((screen.getByPlaceholderText('笔记标题') as HTMLInputElement).readOnly).toBe(false)
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()
    const copy = (await db.getNotes()).find(note => note.title === '电脑上的笔记（副本）')!
    expect(copy.synced).toBeUndefined()
    const files = await db.getFiles(copy.id!)
    expect(files).toHaveLength(1)
    expect(files[0].synced).toBeUndefined()
    expect(await textOf(files[0].data)).toBe('x² + y²')
    // The computer's copy and the phone's own notes are left as they were.
    expect((await db.getSyncedNotes()).map(note => note.title)).toEqual(['电脑上的笔记'])
    fireEvent.click(screen.getByRole('button', { name: '← 返回' }))
    await screen.findByRole('heading', { name: '手机上的笔记' })
    expect(screen.getByText('电脑')).toBeTruthy()
    // Leave the shared database as the other tests expect it.
    for (const note of await db.getNotes()) await db.deleteNote(note.id!)
  })
})

afterEach(() => cleanup())
/** jsdom's Blob has no text(); read it the way every browser can. */
const textOf = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result))
  reader.onerror = () => reject(reader.error)
  reader.readAsText(blob)
})

describe('first-launch note creation', () => {
  it('keeps the create button visible but disabled while loading', () => {
    render(<NoteList db={null} category="全部" categories={['分析']} onSelect={vi.fn()} />)
    expect((screen.getByRole('button', { name: '+ 新建笔记' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('加载中...')).toBeTruthy()
  })

  it('defaults an existing blank category to a legal category', async () => {
    const onSave = vi.fn()
    render(<NoteEditor
      note={{ title: '旧笔记', content: '', category: '', created: 1, updated: 1 }}
      categories={['分析', '代数']}
      db={await Database.getInstance()}
      onSave={onSave} onDelete={vi.fn()} onFileUpload={vi.fn()} onBack={vi.fn()}
    />)
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('分析')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ category: '分析' }))
  })

  it('creates, refreshes, reopens persisted storage, edits and saves in an empty category', async () => {
    const first = render(<App />)
    await screen.findByText('暂无笔记，点击"新建笔记"开始')
    fireEvent.click(screen.getByRole('button', { name: '+ 新建笔记' }))
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('分析')
    fireEvent.change(screen.getByPlaceholderText('笔记标题'), { target: { value: '首次笔记' } })
    fireEvent.change(screen.getByPlaceholderText('输入笔记内容...支持Markdown'), { target: { value: '持久化内容' } })
    // Clearing the selection must still save with a valid default category.
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('heading', { name: '首次笔记' })
    const db = await Database.getInstance()
    const [saved] = await db.getNotes('分析')
    expect(saved).toMatchObject({ title: '首次笔记', content: '持久化内容', category: '分析' })
    expect(saved.id).toBeTypeOf('number')
    first.unmount()

    // Close the actual IDB connection and reset only the in-memory singleton.
    // The next App mount opens the same persisted database, without deleting it.
    ;(db as any).db.close()
    ;(Database as any).instance = null
    render(<App />)
    await screen.findByRole('heading', { name: '首次笔记' })
    fireEvent.click(screen.getByRole('heading', { name: '首次笔记' }))
    expect((screen.getByPlaceholderText('输入笔记内容...支持Markdown') as HTMLTextAreaElement).value).toBe('持久化内容')
    fireEvent.change(screen.getByPlaceholderText('笔记标题'), { target: { value: '编辑后笔记' } })
    fireEvent.change(screen.getByPlaceholderText('输入笔记内容...支持Markdown'), { target: { value: '编辑后内容' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('heading', { name: '编辑后笔记' })
    const reopened = await Database.getInstance()
    expect(await reopened.getNote(saved.id!)).toMatchObject({ title: '编辑后笔记', content: '编辑后内容', category: '分析' })
    expect(await reopened.getNotes()).toHaveLength(1)

    fireEvent.click(screen.getByText('代数', { exact: true }))
    await screen.findByText('暂无笔记，点击"新建笔记"开始')
    fireEvent.click(screen.getByRole('button', { name: '+ 新建笔记' }))
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('代数')
    fireEvent.change(screen.getByPlaceholderText('笔记标题'), { target: { value: '代数笔记' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('heading', { name: '代数笔记' })
    expect(screen.queryByRole('heading', { name: '编辑后笔记' })).toBeNull()
    await waitFor(async () => expect(await reopened.getNotes('代数')).toHaveLength(1))
  })
})
