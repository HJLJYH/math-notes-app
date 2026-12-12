import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import AppTools from './components/AppTools'
import { parseRelease, Update } from './updates'

const mocks = vi.hoisted(() => {
  const state: any = { open: vi.fn(), platform: 'android' }
  let onProgress: ((state: any) => void) | undefined
  const remove = vi.fn(async () => {})
  state.progress = (value: any) => onProgress?.(value)
  state.plugin = {
    canRequestInstall: vi.fn(async () => ({ allowed: true })),
    requestInstallPermission: vi.fn(async () => {}),
    download: vi.fn(async () => ({ cached: false })),
    install: vi.fn(async () => {}),
    addListener: vi.fn(async (_event: string, callback: (state: any) => void) => {
      onProgress = callback
      return Object.assign(Promise.resolve({ remove }), { remove })
    }),
  }
  return state
})
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => mocks.platform }, registerPlugin: () => mocks.plugin }))
vi.mock('@capacitor/app', () => ({ App: { getInfo: async () => ({ build: '1001' }) } }))
vi.mock('@capacitor/browser', () => ({ Browser: { open: mocks.open } }))
vi.mock('./backup', () => ({ exportBackup: vi.fn(), importBackup: vi.fn() }))
const plugin = mocks.plugin
const asset = (code: number) => ({ name: 'math-notes.apk', browser_download_url: `https://github.com/HJLJYH/math-notes-app/releases/download/android-${code}/math-notes.apk`, digest: `sha256:${'a'.repeat(64)}` })
const release = (code = 1002) => ({ tag_name: `android-${code}`, name: '测试版本', body: 'Package: com.mathnotes.stable', assets: [asset(code)] })
const update = () => parseRelease(release())
const options = { url: update().url, sha256: 'a'.repeat(64) }
const setup = (autoUpdate: Update | null = update()) => {
  const onDismissAutoUpdate = vi.fn()
  const view = render(<AppTools db={null} onRestore={vi.fn()} autoUpdate={autoUpdate} onDismissAutoUpdate={onDismissAutoUpdate} />)
  return { ...view, onDismissAutoUpdate }
}
beforeEach(() => { mocks.platform = 'android'; vi.clearAllMocks() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('update card', () => {
  it('offers a release found at launch, shows download progress, then hands over to the installer', async () => {
    let finish!: () => void
    plugin.download.mockImplementationOnce(() => new Promise(resolve => { mocks.progress({ loaded: 1048576, total: 2097152 }); finish = () => resolve({ cached: false }) }))
    setup()
    await screen.findByText('发现新版本：测试版本')
    fireEvent.click(screen.getByRole('button', { name: '立即更新' }))
    await screen.findByText('50%（1.0 MB / 2.0 MB）')
    expect((screen.getByRole('button', { name: '立即更新' }) as HTMLButtonElement).disabled).toBe(true)
    expect(plugin.install).not.toHaveBeenCalled()
    finish()
    await screen.findByText(/已打开系统安装界面/)
    expect(plugin.install).toHaveBeenCalledWith(options)
    expect(mocks.open).not.toHaveBeenCalled()
  })
  it('falls back to the browser download when the in-app download fails', async () => {
    plugin.download.mockRejectedValueOnce(new Error('下载失败：timeout'))
    setup()
    fireEvent.click(await screen.findByRole('button', { name: '立即更新' }))
    expect((await screen.findByRole('alert')).textContent).toContain('下载失败')
    fireEvent.click(screen.getByRole('button', { name: '用浏览器下载' }))
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith({ url: update().url }))
    expect(plugin.install).not.toHaveBeenCalled()
  })
  it('lets the user postpone the release until the next launch', async () => {
    const { onDismissAutoUpdate } = setup()
    fireEvent.click(await screen.findByRole('button', { name: '稍后' }))
    expect(onDismissAutoUpdate).toHaveBeenCalledTimes(1)
    expect(plugin.download).not.toHaveBeenCalled()
  })
  it('checks on demand and reports either an up-to-date or a newer build', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => release(1001) })
    vi.stubGlobal('fetch', fetchMock)
    setup(null)
    fireEvent.click(screen.getByRole('button', { name: '检查应用更新' }))
    await screen.findByText('当前已是最新版本')
    fetchMock.mockResolvedValue({ ok: true, json: async () => release(1002) })
    fireEvent.click(screen.getByRole('button', { name: '检查应用更新' }))
    await screen.findByText('发现新版本：测试版本')
    fireEvent.click(screen.getByRole('button', { name: '稍后' }))
    expect(screen.queryByText('发现新版本：测试版本')).toBeNull()
  })
  it('reports a failed check instead of pretending to be up to date', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }))
    setup(null)
    fireEvent.click(screen.getByRole('button', { name: '检查应用更新' }))
    expect((await screen.findByRole('alert')).textContent).toContain('403')
    expect(screen.queryByText('当前已是最新版本')).toBeNull()
  })
  it('only links to the release on the web, where nothing can be installed', async () => {
    mocks.platform = 'web'
    setup()
    fireEvent.click(await screen.findByRole('button', { name: '下载安装包' }))
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith({ url: update().url }))
    expect(plugin.download).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '用浏览器下载' })).toBeNull()
  })
})
