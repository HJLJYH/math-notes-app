import type { NoteStore } from './store'
import { FileRecord, Note } from './database'

/** Tells the sync service that the request comes from the app, not from some web page that happens to be open. */
export const CLIENT_HEADER = { 'X-Notes-Client': '1' }

interface RemoteFile { id: number; noteId: number; name: string; type: string; size: number }
interface NoteListing { files: RemoteFile[] }

const isListing = (data: unknown): data is NoteListing => !!data && typeof data === 'object' && Array.isArray((data as NoteListing).files)
const toNote = (note: Note): Note => ({ id: note.id, title: note.title, content: note.content, category: note.category, created: note.created, updated: note.updated })

/** Reads the error the service sent, in the words it chose. */
async function unwrap(response: Response): Promise<unknown> {
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const message = (data as { error?: unknown } | null)?.error
    if (response.status === 401) throw new Error('这台电脑已经解除了配对，请重新配对。')
    throw new Error(typeof message === 'string' ? message : `同步服务返回了错误 ${response.status}。`)
  }
  return data
}

/** The notes of the computer, kept by its sync service and edited here in the browser. */
export class ServerStore implements NoteStore {
  readonly kind = 'server' as const
  private base: string
  // Attachments never change under an id, so each is fetched at most once per visit.
  private attachments = new Map<number, FileRecord>()

  private constructor(base: string) {
    this.base = base
  }

  /** The sync service answers on /api/info when the app was loaded from it; any other host is a plain web host. */
  static async connect(): Promise<ServerStore | null> {
    try {
      const response = await fetch(new URL('api/info', document.baseURI), {
        headers: CLIENT_HEADER,
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(2500) : undefined,
      })
      const info: unknown = await response.json()
      return response.ok && (info as { app?: unknown } | null)?.app === 'math-notes-sync'
        ? new ServerStore(new URL('.', document.baseURI).href) : null
    } catch {
      return null
    }
  }

  private async send(route: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(`${this.base}${route}`, { ...init, headers: { ...CLIENT_HEADER, ...init.headers } })
    } catch {
      throw new Error('连不上电脑上的同步服务。请确认它的窗口还开着，然后重试；未保存的修改请先复制到别处。')
    }
  }

  private async call(method: string, route: string, body?: unknown): Promise<unknown> {
    const response = await this.send(route, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
    })
    return unwrap(response)
  }

  async saveNote(note: Note): Promise<Note> {
    const { title, content, category, created } = note
    const saved = await (note.id
      ? this.call('PUT', `api/notes/${note.id}`, { title, content, category })
      : this.call('POST', 'api/notes', { title, content, category, created })) as Note
    return toNote(saved)
  }

  async deleteNote(id: number): Promise<void> {
    await this.call('DELETE', `api/notes/${id}`)
    for (const [fileId, file] of this.attachments) if (file.noteId === id) this.attachments.delete(fileId)
  }

  async getNotes(category?: string): Promise<Note[]> {
    const data = await this.call('GET', 'api/notes') as { notes?: Note[] } | null
    if (!Array.isArray(data?.notes)) throw new Error('同步服务的回应无法识别，请确认电脑上的同步服务是最新版本。')
    return data.notes
      .filter(note => !category || category === '全部' || note.category === category)
      .sort((a, b) => b.updated - a.updated)
      .map(toNote)
  }

  async getNote(id: number): Promise<Note | undefined> {
    const response = await this.send(`api/notes/${id}`)
    if (response.status === 404) return undefined
    return toNote((await unwrap(response) as { note: Note }).note)
  }

  async saveFile(noteId: number, file: File): Promise<void> {
    const meta = await unwrap(await this.send(`api/notes/${noteId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name), 'X-File-Type': file.type || 'application/octet-stream' },
      body: file,
    })) as RemoteFile
    this.attachments.set(meta.id, { id: meta.id, noteId: meta.noteId, name: meta.name, type: meta.type, data: file })
  }

  async getFiles(noteId: number): Promise<FileRecord[]> {
    const data = await this.call('GET', `api/notes/${noteId}`)
    if (!isListing(data)) throw new Error('同步服务的回应无法识别，请确认电脑上的同步服务是最新版本。')
    const files: FileRecord[] = []
    for (const meta of data.files) files.push(await this.attachment(meta))
    return files
  }

  private async attachment(meta: RemoteFile): Promise<FileRecord> {
    const known = this.attachments.get(meta.id)
    if (known) return known
    const response = await this.send(`api/files/${meta.id}`)
    if (!response.ok) await unwrap(response)
    // The service sends every attachment as plain bytes; the type it recorded decides how to show it.
    const data = await response.blob()
    const file = { id: meta.id, noteId: meta.noteId, name: meta.name, type: meta.type, data: data.slice(0, data.size, meta.type) }
    this.attachments.set(meta.id, file)
    return file
  }

  async getFile(id: number): Promise<FileRecord | undefined> {
    return this.attachments.get(id)
  }

  async deleteFile(id: number): Promise<void> {
    await this.call('DELETE', `api/files/${id}`)
    this.attachments.delete(id)
  }

  /** Imports as new notes, as the local database does; unlike there, a failure halfway keeps what came before it. */
  async restoreBackup(notes: Note[], files: FileRecord[]): Promise<void> {
    const ids = new Map<number, number>()
    for (const note of notes) {
      const { id, ...value } = note
      ids.set(id!, (await this.saveNote(value)).id!)
    }
    for (const file of files) await this.saveFile(ids.get(file.noteId)!, new File([file.data], file.name, { type: file.type }))
  }
}
