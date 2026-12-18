import { CapacitorHttp } from '@capacitor/core'
import { FileRecord, Note, syncedId } from './database'

export const SYNC_SETTINGS_KEY = 'math-notes.sync'
const LAST_SYNC_KEY = 'math-notes.sync.time'
/** Goes with every request, so that no web page can make a browser talk to the service on its behalf. */
const CLIENT = { 'X-Notes-Client': '1' }
const OFFLINE = '连不上电脑。请确认电脑上的同步服务窗口开着，并且手机和电脑连的是同一个网络。校园网通常会让设备互相隔离，这时请改用手机热点或家里的 Wi-Fi。'

export interface Pairing { url: string; token: string }
export interface RemoteFile { id: number; noteId: number; name: string; type: string; size: number; sha256: string }
export interface RemoteNote { id: number; title: string; category: string; created: number; updated: number; rev: string; files: RemoteFile[] }
export interface SyncReport { total: number; added: number; updated: number; removed: number; downloaded: number; reused: number }

/** What the phone keeps of the computer's notes. */
export interface SyncTarget {
  getSyncedNotes(): Promise<Note[]>
  getSyncedFile(remoteId: number): Promise<FileRecord | undefined>
  getSyncedFileIds(remoteNoteId: number): Promise<number[]>
  applySynced(note: Note, files: FileRecord[], staleFileIds: number[]): Promise<void>
  removeSynced(remoteIds: number[]): Promise<void>
}

export type SyncProblem = 'unpaired' | 'offline' | 'server'
export class SyncError extends Error {
  constructor(message: string, readonly problem: SyncProblem) {
    super(message)
    this.name = 'SyncError'
  }
}

export interface HttpRequest {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  data?: { code: string }
  responseType: 'json' | 'arraybuffer'
  connectTimeout: number
  readTimeout: number
}
export interface HttpResponse { status: number; data: unknown }
export type Transport = (request: HttpRequest) => Promise<HttpResponse>

/**
 * The phone's own HTTP stack. It talks to the computer directly, so it works for plain http
 * addresses from inside the app; the browser's fetch would refuse those.
 */
export const phoneTransport: Transport = request => CapacitorHttp.request(request) as Promise<HttpResponse>

async function send(run: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw new SyncError(OFFLINE, 'offline')
  }
}

/** The JSON body of a successful answer; the service's own words when it refused. */
function bodyOf(response: HttpResponse): Record<string, unknown> {
  let data: unknown = response.data
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch { data = null }
  }
  if (response.status === 401) throw new SyncError('这台电脑已经解除了配对，请重新配对。', 'unpaired')
  if (response.status < 200 || response.status >= 300) {
    const message = (data as { error?: unknown } | null)?.error
    throw new SyncError(typeof message === 'string' ? message : `同步服务返回了错误 ${response.status}。`, 'server')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyncError('同步服务的回应无法识别，请确认电脑上的同步服务是最新版本。', 'server')
  return data as Record<string, unknown>
}

/** Attachments arrive as base64 text, on the phone as on the web. */
function blobOf(response: HttpResponse, type: string): Blob {
  let text = typeof response.data === 'string' ? response.data : ''
  const comma = text.indexOf(',')
  if (text.startsWith('data:') && comma > 0) text = text.slice(comma + 1)
  text = text.replace(/\s/g, '')
  try {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return new Blob([bytes], { type })
  } catch {
    throw new SyncError('附件内容没有正确到达，请重试。', 'server')
  }
}

const isPairing = (value: unknown): value is Pairing => {
  const pairing = value as Partial<Pairing> | null
  return typeof pairing?.url === 'string' && typeof pairing.token === 'string' && pairing.token.length >= 16
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** Where the user is told the service runs: "192.168.1.5:8788" and pasted full addresses both work. */
export function normalizeUrl(text: string): string {
  const value = text.trim()
  if (!value) throw new SyncError('请填写电脑上显示的地址。', 'server')
  let url: URL
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`) } catch {
    throw new SyncError('地址格式不对。电脑上显示的地址形如 192.168.1.5:8788，请照着填写。', 'server')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new SyncError('地址需要以 http:// 或 https:// 开头。', 'server')
  return url.origin
}

export function getPairing(): Pairing | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SYNC_SETTINGS_KEY) || 'null')
    return isPairing(value) ? value : null
  } catch {
    return null
  }
}
export function savePairing(pairing: Pairing | null): void {
  try {
    if (pairing) localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(pairing))
    else localStorage.removeItem(SYNC_SETTINGS_KEY)
    localStorage.removeItem(LAST_SYNC_KEY)
  } catch { /* no storage: the pairing lasts for this session only */ }
}
export function lastSyncTime(): number {
  const value = Number(localStorage.getItem(LAST_SYNC_KEY))
  return Number.isFinite(value) && value > 0 ? value : 0
}

export async function pair(address: string, code: string, transport: Transport = phoneTransport): Promise<Pairing> {
  const url = normalizeUrl(address)
  const digits = code.trim()
  if (!/^\d{6}$/.test(digits)) throw new SyncError('配对码是电脑上显示的 6 位数字。', 'server')
  const response = await send(() => transport({ url: `${url}/api/pair`, method: 'POST', headers: { ...CLIENT, 'Content-Type': 'application/json' }, data: { code: digits }, responseType: 'json', connectTimeout: 8000, readTimeout: 20000 }))
  if (response.status === 401) throw new SyncError('配对码不正确，请对照电脑上显示的数字。', 'server')
  if (response.status === 429) throw new SyncError('配对码输错太多次，请一分钟后再试。', 'server')
  const { token } = bodyOf(response)
  if (typeof token !== 'string' || token.length < 16) throw new SyncError('同步服务的回应无法识别，请确认电脑上的同步服务是最新版本。', 'server')
  const pairing = { url, token }
  savePairing(pairing)
  return pairing
}

function remoteNote(value: unknown): RemoteNote {
  const note = value as Partial<RemoteNote> | null
  if (!note || !isId(note.id) || typeof note.title !== 'string' || typeof note.category !== 'string' || !Number.isFinite(note.created) || !Number.isFinite(note.updated)
    || typeof note.rev !== 'string' || !Array.isArray(note.files)) throw new SyncError('电脑传来的笔记数据不完整，请在电脑上把同步服务更新到最新版本。', 'server')
  for (const file of note.files) {
    const item = file as Partial<RemoteFile>
    if (!item || !isId(item.id) || item.noteId !== note.id || typeof item.name !== 'string' || typeof item.type !== 'string' || !Number.isSafeInteger(item.size) || !/^[0-9a-f]{64}$/.test(item.sha256 || '')) {
      throw new SyncError('电脑传来的附件信息不完整，请在电脑上把同步服务更新到最新版本。', 'server')
    }
  }
  return note as RemoteNote
}

/**
 * Brings the phone's copies of the computer's notes up to date. Notes are taken one at a time and each
 * is stored only once all of its attachments are in, so an interrupted sync leaves every copy whole.
 */
export async function syncNow(target: SyncTarget, pairing: Pairing, onProgress: (text: string) => void = () => {}, transport: Transport = phoneTransport): Promise<SyncReport> {
  const headers = { ...CLIENT, Authorization: `Bearer ${pairing.token}` }
  const get = async (route: string) => bodyOf(await send(() => transport({ url: `${pairing.url}${route}`, method: 'GET', headers, responseType: 'json', connectTimeout: 8000, readTimeout: 60000 })))
  const listing = (await get('/api/notes')).notes
  if (!Array.isArray(listing)) throw new SyncError('同步服务的回应无法识别，请确认电脑上的同步服务是最新版本。', 'server')
  const remote = listing.map(remoteNote)
  const known = new Map((await target.getSyncedNotes()).map(note => [note.synced!.id, note]))
  const report: SyncReport = { total: remote.length, added: 0, updated: 0, removed: 0, downloaded: 0, reused: 0 }

  for (const [index, meta] of remote.entries()) {
    const existing = known.get(meta.id)
    known.delete(meta.id)
    if (existing?.synced?.rev === meta.rev) continue
    onProgress(`正在同步 ${index + 1}/${remote.length}：${meta.title || '无标题'}`)
    const detail = await get(`/api/notes/${meta.id}`)
    const note = detail.note as Partial<Note> | null
    if (!note || typeof note.title !== 'string' || typeof note.content !== 'string' || typeof note.category !== 'string') {
      throw new SyncError('电脑传来的笔记内容不完整，请重试。', 'server')
    }
    // The listing is checked again against the detail, so only well-formed attachments are stored.
    const files = remoteNote({ ...meta, files: detail.files }).files
    const kept: FileRecord[] = []
    const fresh: FileRecord[] = []
    for (const file of files) {
      const copy = await target.getSyncedFile(file.id)
      // An attachment the computer did not replace is not downloaded again.
      if (copy && copy.synced?.sha256 === file.sha256 && copy.data.size === file.size) { kept.push(copy); report.reused++ } else {
        onProgress(`正在下载附件：${file.name}`)
        const response = await send(() => transport({ url: `${pairing.url}/api/files/${file.id}`, method: 'GET', headers, responseType: 'arraybuffer', connectTimeout: 8000, readTimeout: 300000 }))
        if (response.status !== 200) bodyOf(response)
        const data = blobOf(response, file.type)
        if (data.size !== file.size) throw new SyncError(`附件“${file.name}”没有下载完整，请重试。`, 'offline')
        fresh.push({ id: syncedId(file.id), noteId: syncedId(file.noteId), name: file.name, type: file.type, data, synced: { id: file.id, sha256: file.sha256 } })
        report.downloaded++
      }
    }
    const keep = new Set([...kept, ...fresh].map(file => file.id!))
    const stale = existing ? (await target.getSyncedFileIds(meta.id)).filter(id => !keep.has(id)) : []
    await target.applySynced({
      id: syncedId(meta.id), title: note.title, content: note.content, category: note.category, created: meta.created, updated: meta.updated,
      synced: { id: meta.id, rev: meta.rev },
    }, [...kept, ...fresh], stale)
    if (existing) report.updated++; else report.added++
  }
  if (known.size) {
    onProgress(known.size === 1 ? '正在移除电脑上已删除的笔记' : `正在移除 ${known.size} 篇电脑上已删除的笔记`)
    await target.removeSynced([...known.keys()])
    report.removed = known.size
  }
  try { localStorage.setItem(LAST_SYNC_KEY, String(Date.now())) } catch { /* the time is a convenience only */ }
  return report
}

export function describeReport(report: SyncReport): string {
  if (!report.total) return '电脑上还没有笔记。'
  const changes = [`新增 ${report.added}`, `更新 ${report.updated}`, `移除 ${report.removed}`]
  if (!report.added && !report.updated && !report.removed) return `已是最新：共 ${report.total} 篇笔记。`
  return `已同步，共 ${report.total} 篇笔记：${changes.join('，')}；下载 ${report.downloaded} 个附件，沿用 ${report.reused} 个。`
}
