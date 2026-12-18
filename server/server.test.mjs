// Run with: node --test server/
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSyncServer } from './server.mjs'

// Test notes stay off the system drive on Windows, where nothing should be left on C: without asking.
const scratch = process.platform === 'win32' ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'release', 'server-test') : tmpdir()
await mkdir(scratch, { recursive: true })
const CLIENT = { 'X-Notes-Client': '1' }
const PHONE = { 'X-Test-Role': 'phone' }
/** Every request is from the computer, unless it says it plays the phone. */
const isComputer = request => request.headers['x-test-role'] !== 'phone'
const started = []
const folders = []

async function start(options = {}) {
  await mkdir(scratch, { recursive: true })
  let dataDir = options.dataDir
  if (!dataDir) { dataDir = await mkdtemp(path.join(scratch, 'notes-')); folders.push(dataDir) }
  const service = await createSyncServer({ dataDir, host: '127.0.0.1', port: 0, isComputer, ...options })
  started.push(service)
  return { ...service, dataDir, base: `http://127.0.0.1:${service.port}` }
}
after(async () => {
  for (const service of started) await service.close()
  for (const folder of folders) await rm(folder, { recursive: true, force: true })
})

const call = (base, method, route, { body, headers = {}, raw = false } = {}) => fetch(base + route, {
  method,
  headers: { ...CLIENT, ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
})
const json = async response => ({ status: response.status, headers: response.headers, body: await response.json() })
/** For requests `fetch` refuses to send: other Host names and unnormalised paths. */
const rawRequest = (port, method, pathName, headers = {}) => new Promise((resolve, reject) => {
  const request = httpRequest({ host: '127.0.0.1', port, method, path: pathName, headers: { ...CLIENT, ...headers } }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }))
  })
  request.on('error', reject)
  request.end()
})

async function computerNote(service, extra = {}) {
  const note = (await json(await call(service.base, 'POST', '/api/notes', { body: { title: '泰勒定理', content: '若 f 在 x₀ 处 n 阶可导……', category: '数学分析', ...extra } }))).body
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4 公式与证明\n'), Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256))])
  const uploaded = await json(await call(service.base, 'POST', `/api/notes/${note.id}/files`, {
    raw: true, body: pdf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('证明 定理.pdf'), 'X-File-Type': 'application/pdf' },
  }))
  return { note, pdf, uploaded }
}

test('serves the built app and nothing outside it', async () => {
  const distDir = await mkdtemp(path.join(scratch, 'dist-'))
  folders.push(distDir)
  await writeFile(path.join(distDir, 'index.html'), '<!doctype html><div id="root"></div>')
  await mkdir(path.join(distDir, 'assets'))
  await writeFile(path.join(distDir, 'assets', 'app.js'), 'console.log("app")')
  const service = await start({ distDir })

  const page = await fetch(service.base + '/')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(page.headers.get('cache-control'), 'no-cache')
  assert.match(page.headers.get('content-security-policy'), /^default-src 'self'; script-src 'self';/)
  assert.match(await page.text(), /<div id="root">/)
  const script = await fetch(service.base + '/assets/app.js')
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8')
  // The app has one page: an address without a file extension opens it, with one it is a missing file.
  assert.equal((await fetch(service.base + '/notes/12')).status, 200)
  assert.equal((await fetch(service.base + '/missing.js')).status, 404)
  assert.equal((await fetch(service.base + '/', { method: 'POST' })).status, 405)
  for (const escaped of ['/..%2F..%2Fpackage.json', '/%2e%2e%5cpackage.json', '/assets%2F..%2F..%2Fpackage.json']) {
    const response = await rawRequest(service.port, 'GET', escaped)
    assert.ok([403, 404].includes(response.status), `${escaped} gave ${response.status}`)
    assert.doesNotMatch(response.text, /"name": "math-note-app"/)
  }
})

test('refuses the requests a stray web page or a rebinding name could produce', async () => {
  const service = await start()
  assert.equal((await fetch(service.base + '/api/info')).status, 403)
  assert.equal((await rawRequest(service.port, 'GET', '/api/info', { Host: 'evil.example' })).status, 403)
  assert.equal((await rawRequest(service.port, 'POST', '/api/notes', { Host: 'localhost.evil.example:' + service.port })).status, 403)
  // A page on another address gets no CORS headers, so its browser will not let it read anything.
  const response = await call(service.base, 'GET', '/api/info', { headers: { Origin: 'https://evil.example' } })
  assert.equal(response.headers.get('access-control-allow-origin'), null)
})

test('shares the pairing details with this computer only', async () => {
  const service = await start()
  const info = await json(await call(service.base, 'GET', '/api/info'))
  assert.equal(info.body.app, 'math-notes-sync')
  assert.equal(info.body.addresses[0], `http://localhost:${service.port}`)
  const pairing = await json(await call(service.base, 'GET', '/api/pairing'))
  assert.match(pairing.body.code, /^\d{6}$/)
  assert.equal(pairing.body.dataDirectory, service.dataDir)
  // Without the client header the page of another site cannot even learn the code.
  assert.equal((await fetch(service.base + '/api/pairing')).status, 403)
  assert.equal((await call(service.base, 'GET', '/api/pairing', { headers: PHONE })).status, 403)
})

test('gives a paired phone read-only copies of the notes and attachments of this computer', async () => {
  const service = await start()
  const { note, pdf, uploaded } = await computerNote(service)
  assert.equal(uploaded.status, 201)
  assert.equal(uploaded.body.name, '证明 定理.pdf')
  assert.equal(uploaded.body.size, pdf.length)
  assert.equal(uploaded.body.sha256, createHash('sha256').update(pdf).digest('hex'))

  // Before pairing the phone learns only that the service exists.
  const seen = await json(await call(service.base, 'GET', '/api/info', { headers: PHONE }))
  assert.deepEqual(seen.body, { app: 'math-notes-sync', version: 1 })
  assert.equal((await call(service.base, 'GET', '/api/notes', { headers: PHONE })).status, 401)
  assert.equal((await call(service.base, 'GET', '/api/notes', { headers: { ...PHONE, Authorization: 'Bearer nope' } })).status, 401)
  const wrong = await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: '000000' === service.pairingCode() ? '111111' : '000000' } })
  assert.equal(wrong.status, 401)

  const pairing = (await json(await call(service.base, 'GET', '/api/pairing'))).body.code
  const paired = await json(await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: pairing } }))
  assert.equal(paired.status, 200)
  const phone = { ...PHONE, Authorization: `Bearer ${paired.body.token}` }

  const list = await json(await call(service.base, 'GET', '/api/notes', { headers: phone }))
  assert.equal(list.status, 200)
  assert.equal(list.body.notes.length, 1)
  assert.equal(list.body.notes[0].title, '泰勒定理')
  assert.match(list.body.notes[0].rev, /^[0-9a-f]{64}$/)
  assert.equal(list.body.notes[0].files[0].name, '证明 定理.pdf')
  const file = await call(service.base, 'GET', `/api/files/${uploaded.body.id}`, { headers: phone })
  assert.equal(file.status, 200)
  // Attachments always travel as bytes, whatever their type.
  assert.equal(file.headers.get('content-type'), 'application/octet-stream')
  assert.equal(file.headers.get('x-file-name'), encodeURIComponent('证明 定理.pdf'))
  assert.equal(file.headers.get('x-file-type'), 'application/pdf')
  assert.equal(createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex'), uploaded.body.sha256)

  // Reading is all a phone can do.
  assert.equal((await call(service.base, 'POST', '/api/notes', { headers: phone, body: { title: 'x', content: '', category: '' } })).status, 403)
  assert.equal((await call(service.base, 'PUT', `/api/notes/${note.id}`, { headers: phone, body: { title: 'x', content: '', category: '' } })).status, 403)
  assert.equal((await call(service.base, 'DELETE', `/api/notes/${note.id}`, { headers: phone })).status, 403)
  assert.equal((await call(service.base, 'DELETE', `/api/files/${uploaded.body.id}`, { headers: phone })).status, 403)
  assert.equal((await call(service.base, 'POST', `/api/notes/${note.id}/files`, { headers: phone, raw: true, body: 'x' })).status, 403)
  assert.equal((await call(service.base, 'GET', '/api/pairing', { headers: phone })).status, 403)
  assert.equal((await call(service.base, 'POST', '/api/revoke', { headers: phone })).status, 403)
})

test('lets this computer edit notes, and the phone sees each change', async () => {
  let time = 1_000_000
  const service = await start({ now: () => (time += 1000) })
  const { note, uploaded } = await computerNote(service)
  const paired = (await json(await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: service.pairingCode() } }))).body
  const phone = { ...PHONE, Authorization: `Bearer ${paired.token}` }
  const first = (await json(await call(service.base, 'GET', '/api/notes', { headers: phone }))).body.notes[0]

  const edited = await json(await call(service.base, 'PUT', `/api/notes/${note.id}`, { body: { title: '泰勒定理（补）', content: '带拉格朗日余项的形式', category: '数学分析' } }))
  assert.equal(edited.status, 200)
  assert.equal(edited.body.id, note.id)
  assert.equal(edited.body.created, note.created)
  const second = (await json(await call(service.base, 'GET', `/api/notes/${note.id}`, { headers: phone }))).body
  assert.equal(second.note.content, '带拉格朗日余项的形式')
  assert.notEqual(second.rev, first.rev)
  assert.equal(second.files[0].id, uploaded.body.id)

  const removed = await json(await call(service.base, 'DELETE', `/api/files/${uploaded.body.id}`))
  assert.equal(removed.status, 200)
  assert.equal((await call(service.base, 'GET', `/api/files/${uploaded.body.id}`, { headers: phone })).status, 404)
  const third = (await json(await call(service.base, 'GET', `/api/notes/${note.id}`, { headers: phone }))).body
  assert.equal(third.files.length, 0)
  assert.notEqual(third.rev, second.rev)

  const deleted = await json(await call(service.base, 'DELETE', `/api/notes/${note.id}`))
  assert.equal(deleted.status, 200)
  assert.equal((await call(service.base, 'GET', `/api/notes/${note.id}`, { headers: phone })).status, 404)
  assert.equal((await call(service.base, 'DELETE', `/api/notes/${note.id}`)).status, 404)
  assert.deepEqual(await readdir(path.join(service.dataDir, 'notes')), [])
  assert.deepEqual(await readdir(path.join(service.dataDir, 'files')), [])
  assert.equal((await call(service.base, 'POST', `/api/notes/${note.id}/files`, { raw: true, body: 'x' })).status, 404)
})

test('rejects malformed and oversized content', async () => {
  const service = await start()
  assert.equal((await call(service.base, 'POST', '/api/notes', { raw: true, body: 'not json', headers: { 'Content-Type': 'application/json' } })).status, 400)
  assert.equal((await call(service.base, 'POST', '/api/notes', { raw: true, body: 'x' })).status, 415)
  assert.equal((await call(service.base, 'POST', '/api/notes', { body: { title: '缺分类', content: '' } })).status, 400)
  assert.equal((await call(service.base, 'POST', '/api/notes', { body: { title: '分类是数字', content: '', category: 3 } })).status, 400)
  assert.equal((await call(service.base, 'POST', '/api/notes', { body: { title: '时间不对', content: '', category: '分析', created: '昨天' } })).status, 400)
  assert.equal((await call(service.base, 'POST', '/api/notes', { body: { title: 'x', content: 'x'.repeat(16 * 1024 * 1024 + 1), category: '' } })).status, 413)
  const note = (await json(await call(service.base, 'POST', '/api/notes', { body: { title: '附件测试', content: '', category: '' } }))).body
  assert.equal((await call(service.base, 'POST', `/api/notes/${note.id}/files`, { raw: true, body: 'x', headers: { 'X-File-Name': '..%2F..%2Fsecret' } })).status, 400)
  assert.equal((await call(service.base, 'POST', `/api/notes/${note.id}/files`, { raw: true, body: 'x' })).status, 400)
  assert.equal((await call(service.base, 'POST', `/api/notes/${note.id}/files`, { raw: true, body: Buffer.alloc(64 * 1024 * 1024 + 1), headers: { 'X-File-Name': 'big.bin' } })).status, 413)
  assert.equal((await call(service.base, 'GET', '/api/nothing')).status, 404)
})

test('a revoked phone stays out, and wrong codes are limited', async () => {
  const service = await start()
  const first = service.pairingCode()
  const token = (await json(await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: first } }))).body.token
  const phone = { ...PHONE, Authorization: `Bearer ${token}` }
  assert.equal((await call(service.base, 'GET', '/api/notes', { headers: phone })).status, 200)

  const revoked = await json(await call(service.base, 'POST', '/api/revoke'))
  assert.notEqual(revoked.body.code, first)
  assert.equal(service.pairingCode(), revoked.body.code)
  assert.equal((await call(service.base, 'GET', '/api/notes', { headers: phone })).status, 401)
  assert.equal((await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: first } })).status, 401)
  const again = (await json(await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: service.pairingCode() } }))).body
  assert.notEqual(again.token, token)
  assert.equal((await call(service.base, 'GET', '/api/notes', { headers: { ...PHONE, Authorization: `Bearer ${again.token}` } })).status, 200)

  // Five wrong codes from one address, then it has to wait a minute.
  const wrong = '000000' === service.pairingCode() ? '111111' : '000000'
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: wrong } })).status, 401)
  const limited = await call(service.base, 'POST', '/api/pair', { headers: PHONE, body: { code: wrong } })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '60')
  // The limit is by address and counts failures only: the right code is still accepted once it is not exhausted.
})

test('keeps notes, tokens and ids across restarts, with a fresh pairing code', async () => {
  let clock = 5_000_000
  const options = { now: () => (clock += 1000) }
  const first = await start(options)
  const { note, uploaded } = await computerNote(first)
  const code = first.pairingCode()
  const token = (await json(await call(first.base, 'POST', '/api/pair', { headers: PHONE, body: { code } }))).body.token
  await first.close()
  const second = await start({ ...options, dataDir: first.dataDir })

  assert.notEqual(second.pairingCode(), code)
  const phone = { ...PHONE, Authorization: `Bearer ${token}` }
  const list = (await json(await call(second.base, 'GET', '/api/notes', { headers: phone }))).body.notes
  assert.equal(list.length, 1)
  assert.equal(list[0].id, note.id)
  assert.equal(list[0].files[0].id, uploaded.body.id)
  const later = (await json(await call(second.base, 'POST', '/api/notes', { body: { title: '第二篇', content: '', category: '' } }))).body
  assert.equal(later.id, note.id + 1)
  const next = await json(await call(second.base, 'POST', `/api/notes/${later.id}/files`, { raw: true, body: 'abc', headers: { 'X-File-Name': 'b.txt' } }))
  assert.equal(next.body.id, uploaded.body.id + 1)
})

test('a corrupted note file is skipped and its stray attachment removed', async () => {
  const first = await start()
  const { note, uploaded } = await computerNote(first)
  const original = await readFile(path.join(first.dataDir, 'notes', `${note.id}.json`), 'utf8')
  await writeFile(path.join(first.dataDir, 'notes', '999.json'), '{ not json')
  await writeFile(path.join(first.dataDir, 'files', '424242.bin'), 'orphan')
  await first.close()
  const quiet = console.warn
  console.warn = () => {}
  const second = await start({ dataDir: first.dataDir })
  console.warn = quiet

  assert.deepEqual((await readdir(path.join(second.dataDir, 'files'))).sort(), [`${uploaded.body.id}.bin`])
  const list = (await json(await call(second.base, 'GET', '/api/notes'))).body.notes
  assert.equal(list.length, 1)
  assert.equal(await readFile(path.join(second.dataDir, 'notes', `${note.id}.json`), 'utf8'), original)
})

test('allows one named local page for tests, and no other origin', async () => {
  const service = await start({ origins: ['http://127.0.0.1:4173', 'https://evil.example', 'http://127.0.0.1.evil.example'] })
  const allowed = await call(service.base, 'GET', '/api/info', { headers: { Origin: 'http://127.0.0.1:4173' } })
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://127.0.0.1:4173')
  for (const origin of ['https://evil.example', 'http://127.0.0.1.evil.example', 'null']) {
    const response = await call(service.base, 'GET', '/api/info', { headers: { Origin: origin } })
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }
  // As a browser sends it: the question carries no X-Notes-Client header of its own.
  const preflight = await rawRequest(service.port, 'OPTIONS', '/api/notes', { Origin: 'http://127.0.0.1:4173', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-notes-client, authorization' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers['access-control-allow-origin'], 'http://127.0.0.1:4173')
  assert.match(preflight.headers['access-control-allow-headers'], /authorization/i)
  // Any other page gets no answer it could use, and other names are still refused.
  const stranger = await rawRequest(service.port, 'OPTIONS', '/api/notes', { Origin: 'https://evil.example', Host: 'evil.example' })
  assert.equal(stranger.status, 403)
  assert.equal(stranger.headers['access-control-allow-origin'], undefined)
})

test('when the first port is taken the next free one is used', async () => {
  const first = await start()
  const taken = first.port
  const second = await createSyncServer({ dataDir: first.dataDir, host: '127.0.0.1', port: taken, isComputer })
  started.push(second)
  assert.equal(second.port, taken + 1)
})
