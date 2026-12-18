import { useState, useEffect } from 'react'
import { FileRecord, Note } from '../database'
import type { NoteStore } from '../store'
import { exportFile, MAX_FILE_BYTES } from '../fileTransfer'
import AttachmentGallery from './AttachmentGallery'
import AttachmentViewer from './AttachmentViewer'

interface NoteEditorProps {
  note: Note
  categories: string[]
  onSave: (note: Note) => Promise<void> | void
  onDelete: (id: number) => Promise<void> | void
  onFileUpload: (file: File, noteId: number) => Promise<void> | void
  db: NoteStore | null
  onBack: () => void
  /** Turns a note that came from the computer into a note of this phone; absent where that is not possible. */
  onCopy?: (note: Note) => Promise<void> | void
}
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请检查可用存储空间后重试'

export default function NoteEditor({ note, categories, onSave, onDelete, onFileUpload, db, onBack, onCopy }: NoteEditorProps) {
  const [title, setTitle] = useState(note.title || '')
  const [content, setContent] = useState(note.content || '')
  const [category, setCategory] = useState(note.category || categories[0])
  const [savedNote, setSavedNote] = useState(note)
  const [files, setFiles] = useState<FileRecord[]>([])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [viewer, setViewer] = useState<number | null>(null)
  const draft = () => ({ ...savedNote, title, content, category: category || note.category || categories[0] })
  // A copy of a note from the computer is for reading: it changes only when the computer's does.
  const locked = !!savedNote.synced

  useEffect(() => {
    let active = true
    if (note.id && db) db.getFiles(note.id).then(result => { if (active) setFiles(result) }).catch(e => { if (active) setError(message(e)) })
    return () => { active = false }
  }, [note.id, db])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError(''); setStatus('')
    try { await action() } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  async function upload(selected: File[]) {
    if (!db || !selected.length) return
    await run(async () => {
      if (selected.some(f => f.size > MAX_FILE_BYTES)) throw new Error('单个附件上限25 MB，存储还受设备剩余空间限制；本次尚未上传')
      // Persist the complete current draft first, including existing unsaved edits.
      const saved = await db.saveNote(draft())
      setSavedNote(saved)
      let completed = 0
      try {
        for (const file of selected) {
          setStatus(`正在保存附件 ${completed + 1}/${selected.length}：${file.name}`)
          await onFileUpload(file, saved.id!)
          completed++
          setFiles(await db.getFiles(saved.id!))
        }
        setStatus(`已保存 ${completed} 个附件，笔记正文也已保存`)
      } catch (e) {
        setFiles(await db.getFiles(saved.id!))
        setStatus(`已保存 ${completed}/${selected.length} 个附件；已保存的正文及附件不会丢失`)
        throw e
      }
    })
  }
  async function openExternal(file: FileRecord) {
    await run(async () => { await exportFile(file.data, file.name, true); setStatus('已请求打开附件，请在系统中选择阅读器。') })
  }
  return <div style={{ background: 'white', borderRadius: 8, padding: 16 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 16 }}>
      <button className="btn" disabled={busy} onClick={onBack}>← 返回</button>
      <div>
        {locked ? onCopy && <button className="btn btn-primary" disabled={busy} onClick={() => run(async () => { await onCopy(savedNote) })}>复制为本机笔记</button>
          : <>
            <button className="btn btn-primary" disabled={busy || !db} onClick={() => run(async () => { await onSave(draft()) })}>保存</button>
            {savedNote.id && <button className="btn btn-danger" disabled={busy} onClick={() => run(async () => { await onDelete(savedNote.id!) })}>删除</button>}
          </>}
      </div>
    </div>
    {locked && <p className="sync-banner">这篇笔记来自电脑同步，在手机上只能查看。要修改请到电脑上改；也可以“复制为本机笔记”后在这里编辑。</p>}
    {error && <p role="alert" style={{ color: '#b00020' }}>{error}</p>}
    {status && <p role="status">{status}</p>}
    <input disabled={busy} readOnly={locked} value={title} onChange={e => setTitle(e.target.value)} placeholder="笔记标题" aria-label="笔记标题"
      style={{ width: '100%', padding: 12, fontSize: 18, marginBottom: 12, background: locked ? '#f7f9fc' : undefined }} />
    <select disabled={busy || locked} value={category} onChange={e => setCategory(e.target.value)} style={{ width: '100%', padding: 10, marginBottom: 12 }}>
      <option value="">选择分类</option>
      {categories.map(cat => <option key={cat} value={cat}>{cat}</option>)}
    </select>
    <textarea disabled={busy} readOnly={locked} className="editor" value={content} onChange={e => setContent(e.target.value)} placeholder="输入笔记内容...支持Markdown" style={{ marginBottom: 16 }} />
    {!locked && <label className="file-upload">添加附件（PDF/Word/图片/文本等）
      <input aria-label="添加附件" type="file" multiple disabled={busy || !db} onChange={e => { const selected = Array.from(e.target.files || []); e.target.value = ''; void upload(selected) }} style={{ display: 'none' }} />
    </label>}
    {!locked && <p>单个附件最多25 MB；数据只保存在本机，容量取决于剩余存储空间。上传时自动保存正文。</p>}
    {files.length > 0 && <section><h3>附件 ({files.length})</h3>
      <div><button className="btn" disabled={busy} onClick={() => setViewer(0)}>预览全部</button></div>
      <AttachmentGallery files={files} onOpen={setViewer} />
      {files.map((file, position) => <div key={file.id} style={{ borderBottom: '1px solid #ddd', padding: '12px 0', overflowWrap: 'anywhere' }}>
        <strong>{file.name}</strong> ({(file.data.size / 1024 / 1024).toFixed(2)} MB)
        <div>
          <button className="btn" disabled={busy} onClick={() => setViewer(position)}>预览</button>
          <button className="btn" disabled={busy} onClick={() => void openExternal(file)}>其他应用打开</button>
          <button className="btn" disabled={busy} onClick={() => run(async () => { await exportFile(file.data, file.name); setStatus('已完成导出操作；请在目标应用中确认保存。取消分享不会删除附件。') })}>导出/分享</button>
          {!locked && <button className="btn btn-danger" disabled={busy} onClick={() => run(async () => {
            if (db && confirm('确定要删除这个文件吗？')) { await db.deleteFile(file.id!); setViewer(null); setFiles(await db.getFiles(savedNote.id!)) }
          })}>删除附件</button>}
        </div>
      </div>)}
    </section>}
    {viewer !== null && files[viewer] && <AttachmentViewer files={files} index={viewer} onNavigate={setViewer} onClose={() => setViewer(null)} onOpenExternal={file => void openExternal(file)} />}
  </div>
}
