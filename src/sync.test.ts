import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Database, syncedId } from './database'
import { describeReport, getPairing, lastSyncTime, normalizeUrl, pair, savePairing, syncNow, SyncError, Transport } from './sync'

vi.mock('@capacitor/core', () => ({ CapacitorHttp: { request: mocks.request } }))
const mocks = vi.hoisted(() => ({ request: vi.fn() }))

const TOKEN = 'secret-token-0123456789'
const pairing = { url: 'http://192.168.1.5:8788', token: TOKEN }
const bytes = (text: string) => new TextEncoder().encode(text)
/** jsdom's Blob has no text(); read it the way every browser can. */
const textOf = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result))
  reader.onerror = () => reject(reader.error)
  reader.readAsText(blob)
})
/** A short deterministic stand-in for the service's revisions and checksums. */
function hash(text: string) {
  let a = 0x811c9dc5, b = 0x1000193
  for (let index = 0; index < text.length; index++) { a = (a ^ text.charCodeAt(index)) * 0x01000193 >>> 0; b = (b * 31 + text.charCodeAt(index)) >>> 0 }
  return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).repeat(4)
}
/** The computer as the phone sees it: whatever the transport is asked for, with the same checks as the service. */
function computer() {
  const notes = new Map<number, { title: string; content: string; category: string; created: number; updated: number; files: Map<number, { name: string; type: string; data: Uint8Array }> }>()
  const calls: string[] = []
  const summary = (id: number) => {
    const note = notes.get(id)!
    const files = [...note.files].map(([fileId, file]) => ({ id: fileId, noteId: id, name: file.name, type: file.type, size: file.data.length, sha256: hash(String(file.data)) }))
    return { id, title: note.title, category: note.category, created: note.created, updated: note.updated, rev: hash(JSON.stringify([note.title, note.content, note.category, note.updated, files])), files }
  }
  const transport: Transport = async request => {
    const { pathname } = new URL(request.url)
    calls.push(pathname)
    if (request.headers['X-Notes-Client'] !== '1') return { status: 403, data: { error: '请求缺少客户端标识' } }
    if (request.headers.Authorization !== `Bearer ${TOKEN}`) return { status: 401, data: { error: '还没有配对' } }
    if (pathname === '/api/notes') return { status: 200, data: { notes: [...notes.keys()].map(summary) } }
    const file = pathname.match(/^\/api\/files\/(\d+)$/)
    if (file) for (const note of notes.values()) if (note.files.has(Number(file[1]))) return { status: 200, data: btoa(String.fromCharCode(...note.files.get(Number(file[1]))!.data)) }
    const detail = pathname.match(/^\/api\/notes\/(\d+)$/)
    // As the service does: the listing's fields plus the text of the note.
    if (detail && notes.has(Number(detail[1]))) return { status: 200, data: { note: { ...summary(Number(detail[1])), content: notes.get(Number(detail[1]))!.content }, files: summary(Number(detail[1])).files } }
    return { status: 404, data: { error: '没有这个接口' } }
  }
  const add = (id: number, title: string, files: [number, string, string][] = []) => notes.set(id, {
    title, content: `${title}的正文`, category: '数学分析', created: 1000, updated: 2000,
    files: new Map(files.map(([fileId, name, text]) => [fileId, { name, type: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain', data: bytes(text) }])),
  })
  return { notes, calls, transport, add }
}

beforeEach(() => { localStorage.clear(); mocks.request.mockReset() })
afterEach(() => { vi.clearAllMocks() })

describe('pairing', () => {
  it('accepts the address as the computer shows it and as pasted', () => {
    expect(normalizeUrl('192.168.1.5:8788')).toBe('http://192.168.1.5:8788')
    expect(normalizeUrl(' http://localhost:8788/notes?x=1 ')).toBe('http://localhost:8788')
    expect(() => normalizeUrl('')).toThrow(SyncError)
    expect(() => normalizeUrl('ftp://192.168.1.5')).toThrow(/http:\/\/ 或 https:\/\//)
  })
  it('goes through the phone network stack with the client header and sensible timeouts', async () => {
    mocks.request.mockResolvedValue({ status: 200, data: { token: TOKEN } })
    expect(await pair('10.0.0.2:8788', ' 123456 ')).toEqual({ url: 'http://10.0.0.2:8788', token: TOKEN })
    expect(mocks.request).toHaveBeenCalledWith({ url: 'http://10.0.0.2:8788/api/pair', method: 'POST', headers: { 'X-Notes-Client': '1', 'Content-Type': 'application/json' },
      data: { code: '123456' }, responseType: 'json', connectTimeout: 8000, readTimeout: 20000 })
    expect(getPairing()).toEqual({ url: 'http://10.0.0.2:8788', token: TOKEN })
    savePairing(null)
    expect(getPairing()).toBeNull()
  })
  it('refuses a code that is not six digits before asking the computer, and explains wrong ones', async () => {
    const transport = vi.fn<Transport>()
    await expect(pair('192.168.1.5:8788', '12345', transport)).rejects.toThrow(/6 位数字/)
    expect(transport).not.toHaveBeenCalled()
    transport.mockResolvedValueOnce({ status: 401, data: '{"error":"配对码不正确"}' })
    await expect(pair('192.168.1.5:8788', '000000', transport)).rejects.toThrow(/配对码不正确/)
    expect(getPairing()).toBeNull()
  })
})

describe('syncing the computer\'s notes', () => {
  it('copies new notes and their attachments under ids of their own', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(1, '泰勒公式', [[10, '证明.txt', 'f(x) = Σ f⁽ⁿ⁾(a)(x-a)ⁿ/n!'], [11, '讲义.pdf', '%PDF-1.4']])
    pc.add(2, '极限')
    await db.saveNote({ title: '手机上的笔记', content: '本机', category: '分析', created: 1, updated: Date.now() })
    const report = await syncNow(db, pairing, undefined, pc.transport)
    expect(report).toEqual({ total: 2, added: 2, updated: 0, removed: 0, downloaded: 2, reused: 0 })
    const synced = await db.getSyncedNotes()
    expect(synced.map(note => [note.id, note.title, note.synced!.id, note.content]).sort()).toEqual([[-1, '泰勒公式', 1, '泰勒公式的正文'], [-2, '极限', 2, '极限的正文']])
    const files = await db.getFiles(syncedId(1))
    expect(files.map(file => [file.id, file.noteId, file.name, file.type, file.synced!.id]).sort()).toEqual([[-10, -1, '证明.txt', 'text/plain', 10], [-11, -1, '讲义.pdf', 'application/pdf', 11]])
    expect(await textOf(files.find(file => file.name === '证明.txt')!.data)).toBe('f(x) = Σ f⁽ⁿ⁾(a)(x-a)ⁿ/n!')
    // Local notes keep their ids and stay apart from the copies.
    expect((await db.getNotes()).map(note => note.id ?? 0).sort((a, b) => a - b)).toEqual([-2, -1, 1])
    expect(lastSyncTime()).toBeGreaterThan(0)
  })
  it('never overwrites a note written on the phone, not even one made after a sync', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(6, '甲', [[60, 'a.txt', 'a']])
    pc.add(7, '乙')
    await syncNow(db, pairing, undefined, pc.transport)
    // Written on the phone afterwards: it gets the next id the phone itself counts up to.
    const mine = await db.saveNote({ title: '手机上写的', content: '', category: '分析', created: 1, updated: 1 })
    expect(mine.id).toBeGreaterThan(0)
    await db.saveFile(mine.id!, new File(['mine'], 'mine.txt', { type: 'text/plain' }))
    pc.add(8, '丙', [[61, 'c.txt', 'c'], [62, 'd.txt', 'd']])
    pc.add(9, '丁')
    const report = await syncNow(db, pairing, undefined, pc.transport)
    expect(report.added).toBe(2)
    const all = await db.getNotes()
    // Every note is still there once: no copy landed on the phone's own note.
    expect(new Set(all.map(note => note.id)).size).toBe(all.length)
    for (const title of ['丙', '乙', '丁', '甲', '手机上写的']) expect(all.map(note => note.title)).toContain(title)
    expect(all).toHaveLength(6)
    const kept = (await db.getNote(mine.id!))!
    expect(kept.title).toBe('手机上写的')
    expect(kept.synced).toBeUndefined()
    expect((await db.getFiles(mine.id!)).map(file => file.name)).toEqual(['mine.txt'])
    // Each copy has exactly the attachments its note has on the computer.
    expect((await db.getFiles(syncedId(8))).map(file => file.name).sort()).toEqual(['c.txt', 'd.txt'])
    expect(await db.getFiles(syncedId(7))).toHaveLength(0)
  })
  it('only takes what changed: new text, replaced attachments, and notes the computer deleted', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(1, '泰勒公式', [[10, '证明.txt', 'old'], [11, '讲义.pdf', '%PDF-1.4']])
    pc.add(2, '极限')
    await syncNow(db, pairing, undefined, pc.transport)
    pc.notes.get(1)!.content = '补充了余项'
    pc.notes.get(1)!.updated = 3000
    // The first attachment was replaced under the same id, the second removed, a third added.
    pc.notes.get(1)!.files.set(10, { name: '证明.txt', type: 'text/plain', data: bytes('new proof') })
    pc.notes.get(1)!.files.delete(11)
    pc.notes.get(1)!.files.set(12, { name: '新讲义.pdf', type: 'application/pdf', data: bytes('%PDF-1.7 new') })
    pc.notes.delete(2)
    pc.calls.length = 0
    const progress: string[] = []
    const report = await syncNow(db, pairing, text => progress.push(text), pc.transport)
    expect(report).toEqual({ total: 1, added: 0, updated: 1, removed: 1, downloaded: 2, reused: 0 })
    expect(pc.calls).toEqual(['/api/notes', '/api/notes/1', '/api/files/10', '/api/files/12'])
    expect(progress[0]).toContain('正在同步 1/1：泰勒公式')
    const after = await db.getSyncedNotes()
    expect(after.find(note => note.synced!.id === 1)).toMatchObject({ title: '泰勒公式', content: '补充了余项', updated: 3000 })
    expect(after.find(note => note.synced!.id === 2)).toBeUndefined()
    const files = (await db.getFiles(syncedId(1))).sort((a, b) => b.id! - a.id!)
    expect(files.map(file => [file.name, file.synced!.id])).toEqual([['证明.txt', 10], ['新讲义.pdf', 12]])
    expect(await textOf(files[0].data)).toBe('new proof')
    expect(await textOf(files[1].data)).toBe('%PDF-1.7 new')
    expect((await db.getSyncedFileIds(1)).length).toBe(2)
    expect(await db.getFile(syncedId(11))).toBeUndefined()
    expect(await db.getNote(syncedId(2))).toBeUndefined()
    expect(await db.getFiles(syncedId(2))).toHaveLength(0)
  })
  it('asks only for the list when everything is current', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(3, '不变')
    await syncNow(db, pairing, undefined, pc.transport)
    pc.calls.length = 0
    const report = await syncNow(db, pairing, undefined, pc.transport)
    expect(pc.calls).toEqual(['/api/notes'])
    // Other notes from earlier syncs are still current too.
    expect(report.updated + report.added + report.removed).toBe(0)
    expect(describeReport({ total: 1, added: 0, updated: 0, removed: 0, downloaded: 0, reused: 0 })).toBe('已是最新：共 1 篇笔记。')
    expect(describeReport({ total: 4, added: 1, updated: 2, removed: 1, downloaded: 3, reused: 5 })).toBe('已同步，共 4 篇笔记：新增 1，更新 2，移除 1；下载 3 个附件，沿用 5 个。')
  })
  it('stops with a clear reason when the computer is gone, the pairing ended, or a download is cut short', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(4, '会出问题的笔记', [[40, '大文件.pdf', '%PDF']])
    await expect(syncNow(db, pairing, undefined, async () => { throw new Error('Failed to connect to /192.168.1.5') })).rejects.toMatchObject({ problem: 'offline', message: expect.stringContaining('连不上电脑') })
    await expect(syncNow(db, pairing, undefined, async () => ({ status: 401, data: { error: '还没有配对' } }))).rejects.toMatchObject({ problem: 'unpaired' })
    const short = pc.transport
    const truncated: Transport = async request => request.url.endsWith('/api/files/40')
      ? { status: 200, data: btoa('%PD') } : short(request)
    await expect(syncNow(db, pairing, undefined, truncated)).rejects.toMatchObject({ problem: 'offline', message: expect.stringContaining('没有下载完整') })
    // A note is stored only once all of its attachments are in.
    expect(await db.getNote(syncedId(4))).toBeUndefined()
    expect(await db.getSyncedFileIds(4)).toHaveLength(0)
    const broken: Transport = async request => request.url.endsWith('/api/notes') ? { status: 200, data: { notes: [{ id: 9, files: 'nonsense' }] } } : short(request)
    await expect(syncNow(db, pairing, undefined, broken)).rejects.toMatchObject({ problem: 'server' })
  })
  it('forgets the copies when the phone is unpaired', async () => {
    const db = await Database.getInstance()
    const pc = computer()
    pc.add(5, '会被移除', [[50, 'a.txt', 'a']])
    await syncNow(db, pairing, undefined, pc.transport)
    expect(await db.getSyncedFileIds(5)).toHaveLength(1)
    await db.removeSynced([5])
    expect(await db.getNote(syncedId(5))).toBeUndefined()
    expect(await db.getSyncedFileIds(5)).toHaveLength(0)
  })
})
