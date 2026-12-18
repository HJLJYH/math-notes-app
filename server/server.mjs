// Computer side of 数学笔记: keeps the notes written on this computer and lets a paired phone read them.
//   node server/server.mjs [--port 8788] [--host 0.0.0.0] [--data DIR] [--dist DIR] [--open]
// Needs Node 18 or newer and nothing else. On this computer, start it with 启动电脑版笔记.bat.
//
// Who may do what:
//   - this computer (loopback): everything, including showing the pairing code and writing notes;
//   - a paired phone (any other address with its token): reading notes and attachments only;
//   - anyone else: only /api/info and pairing with the code shown on the computer's screen.
// Every /api request must carry the X-Notes-Client header, so a web page in another browser tab
// cannot make the browser issue requests here, and the Host header must name this machine (no DNS rebinding).
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { networkInterfaces, platform } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = 1
const APP = 'math-notes-sync'
const CLIENT_HEADER = 'x-notes-client'
const JSON_LIMIT = 16 * 1024 * 1024
const FILE_LIMIT = 64 * 1024 * 1024
const PAIR_WINDOW_MS = 60_000
const PAIR_FAILURES = 5
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
}
const CSP = [
  "default-src 'self'", "script-src 'self'", "worker-src 'self' blob:", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self' https://api.github.com",
  "object-src 'none'", "base-uri 'self'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ')

class HttpError extends Error {
  constructor(status, message, headers) {
    super(message)
    this.status = status
    this.headers = headers
  }
}
const sha256 = data => createHash('sha256').update(data).digest('hex')
const isLoopback = address => address === '::1' || address === '::ffff:127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(address || '')
const isId = value => Number.isSafeInteger(value) && value > 0
const limitedText = (value, limit) => typeof value === 'string' && value.length <= limit ? value : null

/** The names a browser may use for this machine: localhost, its own addresses, and loopback. */
function ownNames() {
  const names = new Set(['localhost', '127.0.0.1', '[::1]'])
  for (const items of Object.values(networkInterfaces())) for (const item of items || []) {
    if (item.family === 'IPv4') names.add(item.address)
    else names.add(`[${item.address.replace(/%.*$/, '')}]`)
  }
  return names
}

function hostAllowed(host) {
  if (typeof host !== 'string') return false
  const match = host.toLowerCase().match(/^(\[[^\]]+\]|[^:\s]+)(?::\d{1,5})?$/)
  if (!match) return false
  return ownNames().has(match[1].replace(/%[^\]]+/, ''))
}

/** Only pages served from this same machine may be named as an origin for testing (see --allow-origin). */
function isLocalOrigin(origin) {
  try { return new URL(origin).protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).host.replace(/:\d+$/, '')) } catch { return false; }
}

async function readBody(request, limit) {
  const chunks = []
  let size = 0
  for await (const part of request) {
    size += part.length
    if (size > limit) throw new HttpError(413, '内容太大，超过了同步服务的上限')
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}

async function readJson(request, limit = JSON_LIMIT) {
  const type = String(request.headers['content-type'] || '')
  if (!type.includes('application/json')) throw new HttpError(415, '需要 JSON 格式的内容')
  const body = await readBody(request, limit)
  try { return JSON.parse(body.toString('utf8')) } catch { throw new HttpError(400, 'JSON 内容无法解析') }
}

function sendJson(response, status, data, headers = {}) {
  const body = JSON.stringify(data)
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  response.end(body)
}

async function writeAtomic(target, data) {
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, data)
  await rename(temporary, target)
}

/** What the phone compares to know whether its copy is current. */
const revision = record => sha256(JSON.stringify([record.note.title, record.note.content, record.note.category, record.note.created, record.note.updated,
  record.files.map(file => [file.id, file.name, file.type, file.size, file.sha256])]))

const summary = record => ({ ...record.note, rev: revision(record), files: record.files.map(file => ({ ...file })) })

const isRecord = record => record && isId(record.note?.id) && typeof record.note.title === 'string' && typeof record.note.content === 'string'
  && typeof record.note.category === 'string' && Number.isFinite(record.note.updated) && Number.isFinite(record.note.created)
  && Array.isArray(record.files) && record.files.every(file => isId(file.id) && file.noteId === record.note.id && typeof file.name === 'string'
    && typeof file.type === 'string' && Number.isSafeInteger(file.size) && /^[0-9a-f]{64}$/.test(file.sha256))

async function loadState(dataDir) {
  const notesDir = path.join(dataDir, 'notes')
  const filesDir = path.join(dataDir, 'files')
  await mkdir(notesDir, { recursive: true })
  await mkdir(filesDir, { recursive: true })
  const configPath = path.join(dataDir, 'config.json')
  let config = {}
  try { config = JSON.parse(await readFile(configPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw new Error(`配置文件无法读取：${configPath}`) }
  if (!config || typeof config !== 'object') throw new Error(`配置文件无法读取：${configPath}`)
  const state = {
    notesDir, filesDir, configPath,
    notes: new Map(),
    tokens: new Set(Array.isArray(config.phoneTokens) ? config.phoneTokens.filter(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) : []),
    nextNoteId: Math.max(1, isId(config.nextNoteId) ? config.nextNoteId : 1),
    nextFileId: Math.max(1, isId(config.nextFileId) ? config.nextFileId : 1),
  }
  for (const name of (await readdir(notesDir)).filter(name => /^\d+\.json$/.test(name))) {
    try {
      const record = JSON.parse(await readFile(path.join(notesDir, name), 'utf8'))
      if (!isRecord(record)) throw new Error('unexpected content')
      state.notes.set(record.note.id, record)
      state.nextNoteId = Math.max(state.nextNoteId, record.note.id + 1)
      for (const file of record.files) state.nextFileId = Math.max(state.nextFileId, file.id + 1)
    } catch (error) { console.warn(`已忽略无法读取的笔记文件 ${name}：${error.message}`) }
  }
  // Attachments whose note was removed before their data could be deleted are of no use to anyone.
  const wanted = new Set([...state.notes.values()].flatMap(record => record.files.map(file => `${file.id}.bin`)))
  for (const name of await readdir(filesDir)) if (!wanted.has(name)) await unlink(path.join(filesDir, name)).catch(() => {})
  return state
}

function openBrowser(url) {
  const [command, args] = platform() === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : platform() === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
}

const listen = (server, host, port) => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, host, () => { server.off('error', reject); resolve(server.address()) })
})

/**
 * Starts the sync service.
 * @param {string} dataDir  where notes, attachments and the pairing list are kept
 * @param {string} [distDir]  built web app to serve on `/`; null serves the API only
 * @param {string} [host]  `0.0.0.0` so phones on the same network can reach it
 * @param {number} [port]  tried first; the next free one is used when it is taken
 * @param {Function} [isComputer]  decides whether a request comes from this computer itself; tests substitute it
 *   to play the phone, since they cannot connect from another address
 * @param {string[]} [origins]  pages allowed to call the API from another address on this machine (tests only);
 *   the packaged phone app asks natively and the computer's own page is same-origin, so normally this is empty
 */
export async function createSyncServer({ dataDir, distDir = null, host = '0.0.0.0', port = 8788, origins = [], now = Date.now,
  isComputer = request => isLoopback(request.socket.remoteAddress) } = {}) {
  if (!dataDir) throw new Error('dataDir is required')
  const state = await loadState(dataDir)
  const allowedOrigins = new Set(origins.filter(isLocalOrigin))
  let code = pairingCode()
  const failures = new Map()

  const saveConfig = () => writeAtomic(state.configPath, JSON.stringify({ phoneTokens: [...state.tokens], nextNoteId: state.nextNoteId, nextFileId: state.nextFileId }))
  const writeNote = record => writeAtomic(path.join(state.notesDir, `${record.note.id}.json`), JSON.stringify(record))
  function pairingCode() { return String(randomInt(0, 1_000_000)).padStart(6, '0') }
  const fileMeta = (file, note) => ({ id: file.id, noteId: note.id, name: file.name, type: file.type || 'application/octet-stream', size: file.size, sha256: file.sha256 })
  const publicAddresses = () => [...new Set(Object.values(networkInterfaces()).flat().filter(item => item && item.family === 'IPv4' && !item.internal).map(item => item.address))]
  /** This computer's own address first, then every address a phone on the same network could use. */
  const allAddresses = () => { const port = server.address().port; return [`http://localhost:${port}`, ...publicAddresses().map(address => `http://${address}:${port}`)] }

  async function serveStatic(request, response, pathname) {
    if (!distDir) throw new HttpError(404, '没有网页界面')
    let relative
    try { relative = decodeURIComponent(pathname) } catch { throw new HttpError(400, '地址无法解析') }
    let target = path.resolve(distDir, `.${relative}`)
    if (target !== path.resolve(distDir) && !target.startsWith(path.resolve(distDir) + path.sep)) throw new HttpError(403, '不允许访问这个路径')
    let info = await stat(target).catch(() => null)
    if (!info?.isFile()) {
      // The app has one page: any address without a file extension opens it.
      if (path.extname(relative)) throw new HttpError(404, '文件不存在')
      target = path.join(distDir, 'index.html')
      info = await stat(target).catch(() => null)
      if (!info?.isFile()) throw new HttpError(503, '网页界面还没有构建：在项目目录运行 npm run build')
    }
    response.writeHead(200, {
      'Content-Type': TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': info.size,
      // Always ask for the current file: a new build must show up without clearing the browser cache.
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
      'Referrer-Policy': 'no-referrer',
    })
    if (request.method === 'HEAD') return response.end()
    response.end(await readFile(target))
  }

  const noteById = id => {
    const record = state.notes.get(id)
    if (!record) throw new HttpError(404, '笔记不存在')
    return record
  }

  async function upload(request, response, id) {
    const record = noteById(id)
    const name = decodeURIComponent(String(request.headers['x-file-name'] || '')).trim()
    const type = String(request.headers['x-file-type'] || 'application/octet-stream')
    if (!name || name.length > 255 || /[\\/\u0000-\u001f]/.test(name)) throw new HttpError(400, '附件名不正确')
    const data = await readBody(request, FILE_LIMIT)
    const fileId = state.nextFileId++
    await writeAtomic(path.join(state.filesDir, `${fileId}.bin`), data)
    record.files.push(fileMeta({ id: fileId, name, type: /^[\w.+-]+\/[\w.+-]{0,100}$/.test(type) ? type : 'application/octet-stream', size: data.length, sha256: sha256(data) }, record.note))
    record.note.updated = now()
    await writeNote(record)
    await saveConfig()
    sendJson(response, 201, record.files[record.files.length - 1])
  }

  async function route(request, response) {
    const { pathname } = new URL(request.url, 'http://localhost')
    if (!pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, '不支持这个操作')
      return serveStatic(request, response, pathname)
    }
    if (!hostAllowed(request.headers.host)) throw new HttpError(403, '这个地址不是给同步服务用的')
    // A browser asks first whether a page may send the real request, and that question carries no custom header.
    if (request.method === 'OPTIONS') {
      const origin = allowedOrigins.has(request.headers.origin) ? request.headers.origin : null
      if (!origin) throw new HttpError(403, '这个来源不允许访问')
      response.writeHead(204, {
        'Access-Control-Allow-Origin': origin,
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'X-Notes-Client, Authorization, Content-Type, X-File-Name, X-File-Type',
        'Access-Control-Max-Age': '600',
      })
      return response.end()
    }
    if (request.headers[CLIENT_HEADER] !== '1') throw new HttpError(403, '请求缺少客户端标识')
    const origin = allowedOrigins.has(request.headers.origin) ? request.headers.origin : null
    response.setHeader('Vary', 'Origin')
    if (origin) response.setHeader('Access-Control-Allow-Origin', origin)
    // This computer's own programs are trusted; every other caller needs a token from pairing.
    const local = isComputer(request)
    const presented = String(request.headers.authorization || '').match(/^Bearer (\S{1,400})$/)
    const paired = !!presented && state.tokens.has(sha256(presented[1]))
    const method = request.method
    const match = pattern => pathname.match(pattern)

    if (method === 'GET' && /^\/api\/info$/.test(pathname)) {
      const info = { app: APP, version: VERSION }
      return sendJson(response, 200, local || paired ? { ...info, addresses: allAddresses() } : info)
    }
    if (method === 'GET' && /^\/api\/pairing$/.test(pathname)) {
      if (!local) throw new HttpError(403, '配对码只显示在这台电脑上')
      return sendJson(response, 200, { code, addresses: allAddresses(), dataDirectory: dataDir })
    }
    if (method === 'POST' && pathname === '/api/pair') {
      const address = request.socket.remoteAddress
      let window = failures.get(address)
      if (!window || now() - window.since > PAIR_WINDOW_MS) { window = { since: now(), count: 0 }; failures.set(address, window) }
      if (window.count >= PAIR_FAILURES) throw new HttpError(429, '配对码输错太多次，请一分钟后重试', { 'Retry-After': String(Math.ceil(PAIR_WINDOW_MS / 1000)) })
      const body = await readJson(request, 4096)
      if (body?.code !== code) { window.count++; return sendJson(response, 401, { error: '配对码不正确' }) }
      failures.delete(address)
      const token = randomBytes(32).toString('base64url')
      state.tokens.add(sha256(token))
      await saveConfig()
      return sendJson(response, 200, { token })
    }
    if (method === 'POST' && pathname === '/api/revoke') {
      if (!local) throw new HttpError(403, '只有这台电脑能解除配对')
      state.tokens.clear()
      code = pairingCode()
      await saveConfig()
      return sendJson(response, 200, { code })
    }
    if (!local && !paired) throw new HttpError(401, '还没有配对')
    // Phones only read: notes are edited on the computer.
    if (!local && method !== 'GET') throw new HttpError(403, '手机端只能查看，修改请在电脑上进行')

    if (method === 'GET' && pathname === '/api/notes') {
      return sendJson(response, 200, { notes: [...state.notes.values()].sort((a, b) => b.note.updated - a.note.updated).map(summary) })
    }
    if (method === 'POST' && pathname === '/api/notes') {
      const body = await readJson(request)
      const title = limitedText(body?.title, 500)
      const content = limitedText(body?.content, JSON_LIMIT)
      const category = limitedText(body?.category, 100)
      if (title === null || content === null || category === null || (body.created !== undefined && !Number.isFinite(body.created))) throw new HttpError(400, '笔记内容不完整')
      const id = state.nextNoteId++
      const record = { note: { id, title, content, category, created: Number.isFinite(body.created) ? body.created : now(), updated: now() }, files: [] }
      state.notes.set(id, record)
      await writeNote(record)
      await saveConfig()
      return sendJson(response, 201, record.note)
    }
    let found = match(/^\/api\/notes\/(\d+)$/)
    if (found) {
      const id = Number(found[1])
      if (method === 'GET') { const record = noteById(id); return sendJson(response, 200, { note: record.note, rev: revision(record), files: record.files }) }
      if (method === 'PUT') {
        const record = noteById(id)
        const body = await readJson(request)
        const title = limitedText(body?.title, 500)
        const content = limitedText(body?.content, JSON_LIMIT)
        const category = limitedText(body?.category, 100)
        if (title === null || content === null || category === null) throw new HttpError(400, '笔记内容不完整')
        record.note = { ...record.note, title, content, category, updated: now() }
        await writeNote(record)
        return sendJson(response, 200, record.note)
      }
      if (method === 'DELETE') {
        const record = noteById(id)
        state.notes.delete(id)
        // The note's list goes first; attachments left behind by a crash are removed at the next start.
        await unlink(path.join(state.notesDir, `${id}.json`)).catch(() => {})
        for (const file of record.files) await unlink(path.join(state.filesDir, `${file.id}.bin`)).catch(() => {})
        return sendJson(response, 200, { deleted: id })
      }
    }
    found = match(/^\/api\/notes\/(\d+)\/files$/)
    if (found && method === 'POST') return upload(request, response, Number(found[1]))
    found = match(/^\/api\/files\/(\d+)$/)
    if (found) {
      const fileId = Number(found[1])
      const owner = [...state.notes.values()].find(record => record.files.some(file => file.id === fileId))
      if (!owner) throw new HttpError(404, '附件不存在')
      const file = owner.files.find(item => item.id === fileId)
      if (method === 'GET') {
        const data = await readFile(path.join(state.filesDir, `${fileId}.bin`))
        response.writeHead(200, {
          // Always a generic type: a JSON attachment must still arrive as bytes, not as a parsed value.
          'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store',
          'X-File-Name': encodeURIComponent(file.name), 'X-File-Type': file.type, 'X-File-Size': String(data.length), 'X-File-Sha256': file.sha256,
        })
        return response.end(data)
      }
      if (method === 'DELETE') {
        owner.files = owner.files.filter(item => item.id !== fileId)
        owner.note.updated = now()
        await writeNote(owner)
        await unlink(path.join(state.filesDir, `${fileId}.bin`)).catch(() => {})
        return sendJson(response, 200, { deleted: fileId })
      }
    }
    throw new HttpError(404, '没有这个接口')
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      await route(request, response)
    } catch (error) {
      if (error instanceof HttpError) {
        if (!response.headersSent) sendJson(response, error.status, { error: error.message }, error.headers)
        else response.end()
      } else {
        console.error(error)
        if (!response.headersSent) sendJson(response, 500, { error: '同步服务出了内部错误，详情见电脑上的窗口' })
        else response.end()
      }
    }
  })
  server.headersTimeout = 60_000
  let address
  for (let attempt = 0; !address; attempt++) {
    try { address = await listen(server, host, port + attempt) } catch (error) { if (error.code !== 'EADDRINUSE' || attempt >= 9) throw error }
  }
  if (port && address.port !== port) console.warn(`端口 ${port} 已被占用，改用 ${address.port}。手机上需要重新填写地址。`)

  return {
    server,
    port: address.port,
    url: `http://localhost:${address.port}`,
    /** Every address a phone could use, e.g. http://192.168.1.5:8788. */
    addresses: allAddresses,
    pairingCode: () => code,
    /** Ends every connection, so tests and Ctrl+C do not hang. */
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }),
    openInBrowser: () => openBrowser(`http://localhost:${address.port}`),
  }
}

function parseArguments(argv) {
  const options = { origins: [] }
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index]
    if (key === '--open') options.open = true
    else if (key === '--allow-origin' && argv[index + 1] !== undefined) options.origins.push(argv[++index])
    else if (['--port', '--host', '--data', '--dist'].includes(key) && argv[index + 1] !== undefined) options[key.slice(2)] = argv[++index]
    else throw new Error(`不认识的参数：${key || '(空)'}。可用：--port 端口 --host 地址 --data 笔记目录 --dist 网页目录 --open`)
  }
  return options
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(fileURLToPath(import.meta.url), '..', '..')
  const options = parseArguments(process.argv.slice(2))
  try {
    const service = await createSyncServer({
      host: options.host || '0.0.0.0',
      port: Number(options.port || 8788),
      dataDir: path.resolve(options.data || path.join(root, '..', 'note-data')),
      distDir: options.dist ? path.resolve(options.dist) : path.join(root, 'dist'),
      origins: options.origins,
    })
    console.log('')
    console.log('  数学笔记 · 电脑同步服务已启动')
    console.log(`  笔记保存位置：${path.resolve(options.data || path.join(root, '..', 'note-data'))}`)
    console.log('')
    console.log('  在这台电脑上记笔记：')
    for (const address of service.addresses().slice(0, 1)) console.log(`    ${address}`)
    console.log('')
    console.log('  手机同步：让手机连上和电脑相同的网络，在手机应用的“电脑同步”里填写')
    console.log('  地址和 6 位配对码（配对码在电脑版页面里查看）。手机的地址：')
    for (const address of service.addresses().slice(1)) console.log(`    ${address}`)
    console.log('')
    console.log('  手机第一次连不上时：Windows 防火墙提示请点“允许”；')
    console.log('  校园网通常会隔离设备，请改用手机热点或家里的 Wi-Fi。')
    console.log('  保持这个窗口打开；关闭窗口即停止同步服务。')
    console.log('')
    if (options.open) service.openInBrowser()
    const stop = () => service.close().then(() => process.exit(0))
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  } catch (error) {
    console.error(`同步服务没有启动：${error.message}`)
    process.exitCode = 1
  }
}
