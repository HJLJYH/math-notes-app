import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import SyncPanel from './SyncPanel'
import { Database } from '../database'
import { savePairing, SYNC_SETTINGS_KEY, SyncError } from '../sync'
import type { NoteStore } from '../store'

const mocks = vi.hoisted(() => ({ pair: vi.fn(), syncNow: vi.fn(), firstLaunch: vi.fn(() => true) }))
vi.mock('../sync', async importOriginal => ({ ...(await importOriginal<typeof import('../sync')>()), pair: mocks.pair, syncNow: mocks.syncNow }))
// Each test stands for one launch of the app, in which notes are synced once by themselves.
vi.mock('../launch', () => ({ firstLaunch: mocks.firstLaunch }))

const TOKEN = 'secret-token-0123456789'
const pairing = { url: 'http://192.168.1.5:8788', token: TOKEN }
/** What the real pairing does at the end: remember this computer. */
const paired = () => mocks.pair.mockImplementationOnce(async () => { savePairing(pairing); return pairing })
/** The panel starts folded; open it the way a tap would. */
const unfold = () => { (screen.getByText(/^电脑同步/).closest('details') as HTMLDetailsElement).open = true }
const view = (store: NoteStore | null = null, onSynced = vi.fn()) => { render(<SyncPanel store={store} onSynced={onSynced} />); unfold(); return { onSynced } }
const phone = async (onSynced = vi.fn()) => view(await Database.getInstance(), onSynced)

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  // Every test is a fresh launch, in which the notes are synced once by themselves.
  mocks.firstLaunch.mockReset()
  mocks.firstLaunch.mockImplementation(() => true)
})
afterEach(() => cleanup())

describe('sync panel on the phone', () => {
  it('asks for the address and the six-digit code, then pairs once', async () => {
    paired()
    await phone()
    const button = screen.getByRole('button', { name: '配对' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('电脑地址'), { target: { value: ' 192.168.1.5:8788 ' } })
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: '12ab45' } })
    // Only digits are kept, and five of them are not enough.
    expect((screen.getByLabelText('配对码') as HTMLInputElement).value).toBe('1245')
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: '123456' } })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    await screen.findByText('立即同步')
    // The address is tidied up by the pairing itself.
    expect(mocks.pair).toHaveBeenCalledWith(' 192.168.1.5:8788 ', '123456')
    expect(screen.getByText(/http:\/\/192\.168\.1\.5:8788/)).toBeTruthy()
    expect(localStorage.getItem(SYNC_SETTINGS_KEY)).toContain(TOKEN)
    expect(screen.queryByRole('button', { name: '配对' })).toBeNull()
    expect(screen.getByText('电脑同步（已配对）')).toBeTruthy()
  })
  it('shows why pairing failed and lets the reader try again', async () => {
    mocks.pair.mockRejectedValueOnce(new SyncError('配对码不正确，请对照电脑上显示的数字。', 'server'))
    await phone()
    fireEvent.change(screen.getByLabelText('电脑地址'), { target: { value: '192.168.1.5:8788' } })
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: '000000' } })
    fireEvent.click(screen.getByRole('button', { name: '配对' }))
    expect((await screen.findByRole('alert')).textContent).toContain('配对码不正确')
    expect(localStorage.getItem(SYNC_SETTINGS_KEY)).toBeNull()
    paired()
    fireEvent.click(screen.getByRole('button', { name: '配对' }))
    await screen.findByText('立即同步')
  })
  it('stays unusable until the notes of this phone can be reached', () => {
    view(null)
    fireEvent.change(screen.getByLabelText('电脑地址'), { target: { value: '192.168.1.5:8788' } })
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: '123456' } })
    expect((screen.getByRole('button', { name: '配对' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('syncs by itself at start-up when a computer is paired, reports the outcome and refreshes the list', async () => {
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(pairing))
    localStorage.setItem('math-notes.sync.time', String(Date.parse('2026-12-19T08:00:00Z')))
    mocks.syncNow.mockResolvedValueOnce({ total: 3, added: 1, updated: 2, removed: 0, downloaded: 4, reused: 1 })
    const db = await Database.getInstance()
    const { onSynced } = view(db)
    await screen.findByText('已同步，共 3 篇笔记：新增 1，更新 2，移除 0；下载 4 个附件，沿用 1 个。')
    expect(mocks.syncNow).toHaveBeenCalledTimes(1)
    expect(mocks.syncNow.mock.calls[0][0]).toBe(db)
    expect(mocks.syncNow.mock.calls[0][1]).toEqual(pairing)
    expect(typeof mocks.syncNow.mock.calls[0][2]).toBe('function')
    expect(onSynced).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/上次同步：/)).toBeTruthy()
    // Coming back to the list mounts the panel again; that is not a new launch, so nothing happens by itself.
    cleanup()
    mocks.firstLaunch.mockReturnValueOnce(false)
    view(db)
    await waitFor(() => expect(screen.getByText('立即同步')).toBeTruthy())
    expect(mocks.syncNow).toHaveBeenCalledTimes(1)
    // A second sync needs a tap; the start-up one is not repeated.
    mocks.syncNow.mockResolvedValueOnce({ total: 3, added: 0, updated: 0, removed: 0, downloaded: 0, reused: 0 })
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }))
    await screen.findByText('已是最新：共 3 篇笔记。')
    expect(mocks.syncNow).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '解除配对' }))
    await screen.findByRole('button', { name: '配对' })
    expect(localStorage.getItem(SYNC_SETTINGS_KEY)).toBeNull()
  })
  it('waits for the notes of this phone to open before syncing by itself at start-up', async () => {
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(pairing))
    mocks.syncNow.mockResolvedValue({ total: 1, added: 1, updated: 0, removed: 0, downloaded: 0, reused: 0 })
    const db = await Database.getInstance()
    const panel = render(<SyncPanel store={null} onSynced={vi.fn()} />)
    expect(mocks.syncNow).not.toHaveBeenCalled()
    // The first moment the notes are there counts as the launch; coming back to the list later does not.
    mocks.firstLaunch.mockReturnValueOnce(true).mockReturnValue(false)
    panel.rerender(<SyncPanel store={db} onSynced={vi.fn()} />)
    await waitFor(() => expect(mocks.syncNow).toHaveBeenCalledTimes(1))
    panel.rerender(<SyncPanel store={db} onSynced={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('立即同步')).toBeTruthy())
    expect(mocks.syncNow).toHaveBeenCalledTimes(1)
  })
  it('does not sync at start-up without a pairing', async () => {
    await phone()
    expect(mocks.syncNow).not.toHaveBeenCalled()
  })
  it('forgets the pairing when the computer no longer knows this phone', async () => {
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(pairing))
    mocks.syncNow.mockRejectedValueOnce(new SyncError('这台电脑已经解除了配对，请重新配对。', 'unpaired'))
    await phone()
    expect((await screen.findByRole('alert')).textContent).toContain('解除了配对')
    await screen.findByRole('button', { name: '配对' })
    expect(localStorage.getItem(SYNC_SETTINGS_KEY)).toBeNull()
  })
  it('keeps the pairing and explains when the computer cannot be reached', async () => {
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(pairing))
    mocks.syncNow.mockRejectedValueOnce(new SyncError('连不上电脑。', 'offline'))
    await phone()
    expect((await screen.findByRole('alert')).textContent).toBe('连不上电脑。')
    expect(screen.getByRole('button', { name: '立即同步' })).toBeTruthy()
    expect(localStorage.getItem(SYNC_SETTINGS_KEY)).toContain(TOKEN)
  })
})

describe('sync panel on the computer', () => {
  it('shows where the notes are kept, the address a phone needs and the pairing code', async () => {
    let code = '004321'
    const fetchMock = vi.fn(async (_route: string, init?: RequestInit) => {
      if (init?.method === 'POST') code = '111222'
      return { ok: true, status: 200, json: async () => ({ code, addresses: ['http://localhost:8788', 'http://192.168.1.5:8788'], dataDirectory: 'D:\\ProgramData\\note-data' }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      render(<SyncPanel store={{ kind: 'server' } as unknown as NoteStore} onSynced={vi.fn()} />)
      await screen.findByText('004321')
      expect(screen.getByText('http://192.168.1.5:8788')).toBeTruthy()
      expect(screen.queryByText('http://localhost:8788')).toBeNull()
      expect(screen.getByText(/note-data/)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '更换配对码并解除已配对的手机' }))
      await screen.findByText('111222')
      expect(screen.queryByText('004321')).toBeNull()
      expect(fetchMock).toHaveBeenCalledWith('api/pairing', { method: 'GET', headers: { 'X-Notes-Client': '1' } })
      expect(fetchMock).toHaveBeenCalledWith('api/revoke', { method: 'POST', headers: { 'X-Notes-Client': '1' } })
    } finally { vi.unstubAllGlobals() }
  })
  it('reports when the service does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: '同步服务出了内部错误' }) })))
    try {
      render(<SyncPanel store={{ kind: 'server' } as unknown as NoteStore} onSynced={vi.fn()} />)
      expect((await screen.findByRole('alert')).textContent).toContain('内部错误')
      expect((screen.getByRole('button', { name: '更换配对码并解除已配对的手机' }) as HTMLButtonElement).disabled).toBe(true)
    } finally { vi.unstubAllGlobals() }
  })
})
