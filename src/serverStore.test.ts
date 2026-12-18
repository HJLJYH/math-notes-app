import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ServerStore } from './serverStore'

// The app under jsdom is served from http://localhost:3000/.
const BASE = 'http://localhost:3000/'
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body })

/** The sync service as the computer's page uses it, with the same checks as the real one. */
function computer() {
  const notes = new Map<number, { id: number; title: string; content: string; category: string; created: number; updated: number; files: { id: number; noteId: number; name: string; type: string }[] }>()
  const blobs = new Map<number, Blob>()
  const calls: { path: string; method: string; init: RequestInit }[] = []
  let nextNote = 1, nextFile = 1
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    const headers = new Headers(init.headers)
    calls.push({ path: url.pathname, method, init })
    if (!url.href.startsWith(BASE)) return reply(404, { error: 'wrong place' })
    if (headers.get('X-Notes-Client') !== '1') return reply(403, { error: '请求缺少客户端标识' })
    const path = url.pathname
    if (path === '/api/info') return reply(200, { app: 'math-notes-sync', version: 1 })
    const body = async () => (typeof init.body === 'string' ? JSON.parse(init.body) : {})
    if (path === '/api/notes' && method === 'GET') return reply(200, { notes: [...notes.values()].map(note => ({ ...note, rev: 'r'.repeat(64), files: note.files })) })
    if (path === '/api/notes' && method === 'POST') {
      const data = await body()
      if (typeof data.title !== 'string') return reply(400, { error: '笔记内容不完整' })
      const note = { id: nextNote++, title: data.title, content: data.content, category: data.category, created: data.created, updated: 5000 + nextNote }
      notes.set(note.id, { ...note, files: [] })
      return reply(201, note)
    }
    const detail = path.match(/^\/api\/notes\/(\d+)$/)
    const note = detail ? notes.get(Number(detail[1])) : undefined
    if (detail && !note) return reply(404, { error: '笔记不存在' })
    if (detail && method === 'GET') return reply(200, { note, files: note!.files })
    if (detail && method === 'DELETE') { notes.delete(note!.id); return reply(200, { deleted: note!.id }) }
    if (detail && method === 'PUT') {
      const data = await body()
      const updated = { ...note!, title: data.title, content: data.content, category: data.category, updated: 9000 }
      notes.set(note!.id, updated)
      return reply(200, updated)
    }
    const upload = path.match(/^\/api\/notes\/(\d+)\/files$/)
    if (upload && method === 'POST') {
      const owner = notes.get(Number(upload[1]))
      if (!owner) return reply(404, { error: '笔记不存在' })
      const file = { id: nextFile++, noteId: owner.id, name: decodeURIComponent(headers.get('X-File-Name') || ''), type: headers.get('X-File-Type') || '' }
      blobs.set(file.id, init.body as Blob)
      owner.files.push(file)
      return reply(201, file)
    }
    const file = path.match(/^\/api\/files\/(\d+)$/)
    if (file && method === 'GET' && blobs.has(Number(file[1]))) return { ok: true, status: 200, json: async () => ({}), blob: async () => blobs.get(Number(file[1]))!.slice(0, 0, 'application/octet-stream') }
    if (file && method === 'DELETE') {
      for (const owner of notes.values()) owner.files = owner.files.filter(item => item.id !== Number(file[1]))
      return reply(200, { deleted: Number(file[1]) })
    }
    return reply(404, { error: '没有这个接口' })
  })
  return { notes, blobs, calls, fetchMock }
}

let pc: ReturnType<typeof computer>
beforeEach(() => { pc = computer(); vi.stubGlobal('fetch', pc.fetchMock) })
afterEach(() => { vi.unstubAllGlobals() })

describe('recognising the sync service', () => {
  it('opens the computer\'s notes when the app was loaded from the service', async () => {
    const store = await ServerStore.connect()
    expect(store).toBeInstanceOf(ServerStore)
    expect(store!.kind).toBe('server')
    expect(String(pc.fetchMock.mock.calls[0][0])).toBe(`${BASE}api/info`)
    expect(new Headers(pc.fetchMock.mock.calls[0][1]?.headers).get('X-Notes-Client')).toBe('1')
  })
  it('falls back to the device for any other host, a wrong answer or no answer at all', async () => {
    pc.fetchMock.mockResolvedValueOnce(reply(404, {}))
    expect(await ServerStore.connect()).toBeNull()
    pc.fetchMock.mockResolvedValueOnce(reply(200, { app: 'something-else' }))
    expect(await ServerStore.connect()).toBeNull()
    pc.fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await ServerStore.connect()).toBeNull()
  })
})

describe('the computer\'s notes in the browser', () => {
  const connect = async () => { const store = await ServerStore.connect(); if (!(store instanceof ServerStore)) throw new Error('not connected'); return store }

  it('creates and updates notes through the service', async () => {
    const store = await connect()
    const saved = await store.saveNote({ title: '一致收敛', content: 'M 判别法', category: '数学分析', created: 123, updated: 0 })
    expect(saved).toEqual({ id: 1, title: '一致收敛', content: 'M 判别法', category: '数学分析', created: 123, updated: 5002 })
    const sent = pc.calls.find(call => call.method === 'POST')
    expect(sent?.path).toBe('/api/notes')
    expect(JSON.parse(sent!.init.body as string)).toEqual({ title: '一致收敛', content: 'M 判别法', category: '数学分析', created: 123 })
    expect(new Headers(sent!.init.headers).get('Content-Type')).toBe('application/json')

    const renamed = await store.saveNote({ ...saved, title: '函数项级数' })
    expect(renamed).toMatchObject({ id: 1, title: '函数项级数', updated: 9000 })
    const put = pc.calls.find(call => call.method === 'PUT')
    expect(put?.path).toBe('/api/notes/1')
    expect(JSON.parse(put!.init.body as string)).toEqual({ title: '函数项级数', content: 'M 判别法', category: '数学分析' })
  })

  it('uploads attachments with their names and types intact and fetches each only once', async () => {
    const store = await connect()
    const note = await store.saveNote({ title: '附件', content: '', category: '', created: 1, updated: 0 })
    const pdf = new File(['%PDF-1.4 讲义'], '讲义 第一讲.pdf', { type: 'application/pdf' })
    await store.saveFile(note.id!, pdf)
    const upload = pc.calls.find(call => call.path === '/api/notes/1/files')!
    expect(upload.method).toBe('POST')
    expect(upload.init.body).toBe(pdf)
    expect(new Headers(upload.init.headers).get('X-File-Name')).toBe(encodeURIComponent('讲义 第一讲.pdf'))
    expect(new Headers(upload.init.headers).get('X-File-Type')).toBe('application/pdf')

    const first = await store.getFiles(note.id!)
    expect(first).toMatchObject([{ id: 1, noteId: 1, name: '讲义 第一讲.pdf', type: 'application/pdf' }])
    expect(first[0].data.size).toBe(pdf.size)
    const downloads = () => pc.calls.filter(call => call.path === '/api/files/1').length
    // What was just uploaded is at hand already.
    expect(downloads()).toBe(0)
    expect(await store.getFiles(note.id!)).toEqual(first)
    expect(await store.getFile(1)).toEqual(first[0])

    // A page opened later downloads every attachment once and keeps it for the visit.
    const later = await connect()
    expect(downloads()).toBe(0)
    expect(await later.getFiles(note.id!)).toMatchObject([{ id: 1, name: '讲义 第一讲.pdf', type: 'application/pdf' }])
    expect(downloads()).toBe(1)
    expect(await later.getFiles(note.id!)).toMatchObject([{ id: 1 }])
    expect(downloads()).toBe(1)
    const other = await later.saveNote({ title: '另一篇', content: '', category: '', created: 1, updated: 0 })
    await expect(later.getFiles(other.id!)).resolves.toEqual([])

    await store.deleteFile(1)
    expect(await store.getFiles(note.id!)).toEqual([])
    expect(await store.getFile(1)).toBeUndefined()
    await store.deleteNote(note.id!)
    expect((await store.getNotes()).map(item => item.title)).toEqual(['另一篇'])
  })

  it('lists notes newest first and by category, and says when the service lost one', async () => {
    const store = await connect()
    await store.saveNote({ title: '旧', content: '', category: '代数', created: 1, updated: 0 })
    await store.saveNote({ title: '新', content: '', category: '数学分析', created: 2, updated: 0 })
    expect((await store.getNotes()).map(note => note.title)).toEqual(['新', '旧'])
    expect((await store.getNotes('代数')).map(note => note.title)).toEqual(['旧'])
    expect((await store.getNotes('全部')).map(note => note.title)).toEqual(['新', '旧'])
    expect(await store.getNote(1)).toMatchObject({ title: '旧' })
    expect(await store.getNote(99)).toBeUndefined()
    await expect(store.saveNote({ id: 99, title: 'x', content: '', category: '', created: 1, updated: 0 })).rejects.toThrow('笔记不存在')
  })

  it('imports a backup as new notes with their dates', async () => {
    const store = await connect()
    await store.restoreBackup(
      [{ id: 50, title: '备份', content: '内容', category: '分析', created: 777, updated: 888, synced: { id: 9, rev: 'r' } }],
      [{ id: 60, noteId: 50, name: '图.png', type: 'image/png', data: new Blob(['img'], { type: 'image/png' }), synced: { id: 8, sha256: 's' } }])
    const [note] = await store.getNotes()
    expect(note).toMatchObject({ id: 1, title: '备份', created: 777 })
    expect(note.synced).toBeUndefined()
    expect(await store.getFiles(1)).toMatchObject([{ name: '图.png', type: 'image/png' }])
  })

  it('explains when the service cannot be reached instead of failing silently', async () => {
    const store = await connect()
    pc.fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(store.getNotes()).rejects.toThrow(/连不上电脑上的同步服务/)
  })
})
