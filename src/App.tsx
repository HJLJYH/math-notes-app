import { useState, useEffect } from 'react'
import { Capacitor } from '@capacitor/core'
import { Database, Note } from './database'
import { NoteStore, openStore } from './store'
import NoteEditor from './components/NoteEditor'
import NoteList from './components/NoteList'
import Categories from './components/Categories'
import AppTools from './components/AppTools'
import { clearExportCache } from './fileTransfer'
import { Update, autoCheckUpdate } from './updates'

const CATEGORIES = [
  '分析',
  '代数', 
  '数学分析',
  '高等代数',
  '丘赛计算数学',
  '丘赛分析方向',
  '丘赛代数方向',
  'cmc数学b类',
  '博资考'
]

function App() {
  const [store, setStore] = useState<NoteStore | null>(null)
  const [category, setCategory] = useState<string>('全部')
  const [editingNote, setEditingNote] = useState<Note | null>(null)
  const [revision, setRevision] = useState(0)
  const [initError, setInitError] = useState('')
  const [pendingUpdate, setPendingUpdate] = useState<Update | null>(null)
  const [postponedUpdate, setPostponedUpdate] = useState(0)

  useEffect(() => {
    let active = true
    // The notes of this device, or those of the computer when the app was loaded from its sync service.
    openStore().then(opened => { if (active) setStore(opened) })
      .catch((e: Error) => setInitError(`本地数据库打开失败：${e.message}。请勿清除数据或卸载。`))
    void clearExportCache()
    return () => { active = false }
  }, [])

  useEffect(() => {
    // Native app only: look once per launch for a newer release, quietly when offline.
    if (!Capacitor.isNativePlatform()) return
    let active = true
    autoCheckUpdate().then(update => { if (active && update) setPendingUpdate(update) })
    return () => { active = false }
  }, [])

  const handleCategoryChange = (cat: string) => {
    setCategory(cat)
    setEditingNote(null)
  }

  const handleNoteSelect = (note: Note) => {
    setEditingNote(note)
  }

  const handleNoteSave = async (note: Note) => {
    if (store) {
      await store.saveNote(note)
      setEditingNote(null)
    }
  }

  const handleNoteDelete = async (id: number) => {
    if (store && confirm('确定要删除这个笔记吗？')) {
      await store.deleteNote(id)
      setEditingNote(null)
    }
  }

  const handleFileUpload = async (file: File, noteId: number) => {
    if (store) {
      await store.saveFile(noteId, file)
    }
  }

  /** A note that came from the computer becomes an ordinary note of this phone, attachments included. */
  const handleNoteCopy = async (note: Note) => {
    if (!(store instanceof Database)) return
    const { id: _id, synced: _synced, ...copy } = note
    const saved = await store.saveNote({ ...copy, title: `${note.title}（副本）`, created: Date.now() })
    for (const file of await store.getFiles(note.id!)) await store.saveFile(saved.id!, new File([file.data], file.name, { type: file.type }))
    setEditingNote(saved)
    setRevision(value => value + 1)
  }

  return (
    <div className="container">
      <header style={{ 
        background: '#4A90E2', 
        color: 'white', 
        padding: '16px', 
        marginBottom: '16px',
        boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
      }}>
        <h1 style={{ margin: 0, fontSize: '24px' }}>数学笔记</h1>
        <p style={{ margin: '8px 0 0', opacity: 0.9, fontSize: '14px' }}>
          离线数学笔记 | PDF·Word 预览 | 电脑同步
        </p>
      </header>

      {initError && <p role="alert">{initError}</p>}
      {!editingNote && <AppTools db={store} onRestore={() => setRevision(r => r + 1)}
        autoUpdate={pendingUpdate && postponedUpdate !== pendingUpdate.versionCode ? pendingUpdate : null}
        onDismissAutoUpdate={() => setPostponedUpdate(pendingUpdate?.versionCode || 0)} />}
      {editingNote ? (
        <NoteEditor
          key={editingNote.synced ? `computer-${editingNote.synced.id}` : editingNote.id ?? 'new'}
          note={editingNote}
          categories={CATEGORIES}
          onSave={handleNoteSave}
          onDelete={handleNoteDelete}
          onFileUpload={handleFileUpload}
          onCopy={handleNoteCopy}
          db={store}
          onBack={() => setEditingNote(null)}
        />
      ) : (
        <>
          <Categories 
            categories={CATEGORIES}
            current={category}
            onChange={handleCategoryChange}
          />
          <NoteList
            key={revision}
            categories={CATEGORIES}
            db={store}
            category={category}
            onSelect={handleNoteSelect}
          />
        </>
      )}
    </div>
  )
}

export default App
