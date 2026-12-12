import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkUpdate, openUpdate, parseRelease, runInAppUpdate } from './updates'

const mocks = vi.hoisted(() => {
  const state: any = { open: vi.fn() }
  let onProgress: ((state: any) => void) | undefined
  const remove = vi.fn(async () => {})
  state.progress = (value: any) => onProgress?.(value)
  state.resume = () => state.onResume?.()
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
  state.app = {
    getInfo: async () => ({ build: '1001' }),
    addListener: vi.fn(async (_event: string, callback: () => void) => { state.onResume = callback; return { remove } }),
  }
  return state
})
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' }, registerPlugin: () => mocks.plugin }))
vi.mock('@capacitor/app', () => ({ App: mocks.app }))
vi.mock('@capacitor/browser', () => ({ Browser: { open: mocks.open } }))
const plugin = mocks.plugin
const release = () => ({ tag_name: 'android-1002', name: '测试版本', body: 'Package: com.mathnotes.stable', assets: [{ name: 'math-notes.apk', browser_download_url: 'https://github.com/HJLJYH/math-notes-app/releases/download/android-1002/math-notes.apk', digest: `sha256:${'a'.repeat(64)}` }] })
const update = () => parseRelease(release())
const options = { url: update().url, sha256: 'a'.repeat(64) }
beforeEach(() => {
  plugin.canRequestInstall.mockResolvedValue({ allowed: true })
  plugin.download.mockResolvedValue({ cached: false })
  plugin.install.mockResolvedValue(undefined)
  mocks.onResume = undefined
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('APK update trust boundary', () => {
  it('accepts only release assets from the fixed repository with a valid GitHub SHA256', () => {
    expect(parseRelease(release())).toMatchObject({ versionCode: 1002, sha256: 'a'.repeat(64) })
    const raw = release(); raw.assets[0].browser_download_url = 'https://evil.example/app.apk'
    expect(() => parseRelease(raw)).toThrow('可信发布地址')
    raw.assets[0].browser_download_url = release().assets[0].browser_download_url
    raw.assets[0].digest = ''
    expect(() => parseRelease(raw)).toThrow('SHA-256')
    expect(() => parseRelease({ ...release(), prerelease: true })).toThrow()
    expect(() => parseRelease({ ...release(), body: 'Package: com.mathnotes.app' })).toThrow('稳定版包名')
  })
  it('compares the installed native build and never opens anything during check', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => release() }))
    const result = await checkUpdate()
    expect(result.current).toBe(1001)
    expect(result.update.versionCode).toBe(1002)
    expect(mocks.open).not.toHaveBeenCalled()
    await openUpdate(result.update)
    expect(mocks.open).toHaveBeenCalledWith({ url: result.update.url })
  })
  it('reports offline errors without modifying local storage or loading code', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await expect(checkUpdate()).rejects.toThrow('offline')
  })
  it('rejects tampered download links at confirmation time', async () => {
    await expect(openUpdate({ ...update(), url: 'http://evil.example' })).rejects.toThrow('无效')
  })
})

describe('in-app update flow', () => {
  it('downloads with progress, then installs exactly the validated release asset', async () => {
    const phases: string[] = []
    const progress = vi.fn()
    plugin.download.mockImplementationOnce(async () => { mocks.progress({ loaded: 50, total: 100 }); return { cached: false } })
    await runInAppUpdate(update(), phase => phases.push(phase), progress)
    expect(phases).toEqual(['downloading', 'permission', 'installing'])
    expect(progress).toHaveBeenCalledWith({ loaded: 50, total: 100 })
    expect(plugin.download).toHaveBeenCalledWith(options)
    expect(plugin.install).toHaveBeenCalledWith(options)
    expect(mocks.open).not.toHaveBeenCalled()
  })
  it('stops before download unless the target is this project\'s own release', async () => {
    await expect(runInAppUpdate({ ...update(), url: 'https://evil.example/app.apk' }, vi.fn(), vi.fn())).rejects.toThrow('无效')
    await expect(runInAppUpdate({ ...update(), sha256: 'b'.repeat(63) }, vi.fn(), vi.fn())).rejects.toThrow('无效')
    expect(plugin.download).not.toHaveBeenCalled()
    expect(plugin.install).not.toHaveBeenCalled()
  })
  it('waits for the user to return from system settings and never installs without permission', async () => {
    plugin.canRequestInstall.mockResolvedValueOnce({ allowed: false }).mockResolvedValueOnce({ allowed: true })
    plugin.download.mockResolvedValueOnce({ cached: true })
    plugin.requestInstallPermission.mockImplementationOnce(async () => {
      expect(mocks.app.addListener).toHaveBeenCalledWith('resume', expect.any(Function))
    })
    const done = runInAppUpdate(update(), vi.fn(), vi.fn())
    await vi.waitFor(() => expect(plugin.requestInstallPermission).toHaveBeenCalledTimes(1))
    // Still on the settings screen: nothing may be installed yet.
    expect(plugin.install).not.toHaveBeenCalled()
    mocks.resume()
    await done
    expect(plugin.install).toHaveBeenCalledTimes(1)
  })
  it('does not install when permission is still missing after settings', async () => {
    plugin.canRequestInstall.mockResolvedValue({ allowed: false })
    const assertion = expect(runInAppUpdate(update(), vi.fn(), vi.fn())).rejects.toThrow('安装未知应用')
    await vi.waitFor(() => expect(plugin.requestInstallPermission).toHaveBeenCalledTimes(1))
    mocks.resume()
    await assertion
    expect(plugin.install).not.toHaveBeenCalled()
  })
  it('surfaces download failures instead of installing', async () => {
    plugin.download.mockRejectedValueOnce(new Error('安装包校验失败，已丢弃'))
    await expect(runInAppUpdate(update(), vi.fn(), vi.fn())).rejects.toThrow('校验失败')
    expect(plugin.install).not.toHaveBeenCalled()
  })
})

describe('automatic check at launch', () => {
  // The once-per-launch promise lives in the module, so each case loads a fresh copy.
  const fresh = async () => { vi.resetModules(); return await import('./updates') }
  it('reports a newer build and checks only once per launch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => release() })
    vi.stubGlobal('fetch', fetchMock)
    const api = await fresh()
    const [first, second] = await Promise.all([api.autoCheckUpdate(), api.autoCheckUpdate()])
    expect(first?.versionCode).toBe(1002)
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.open).not.toHaveBeenCalled()
  })
  it('stays quiet when the installed build is already current', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...release(), tag_name: 'android-1001', assets: [{ ...release().assets[0], browser_download_url: 'https://github.com/HJLJYH/math-notes-app/releases/download/android-1001/math-notes.apk' }] }) }))
    const api = await fresh()
    expect(await api.autoCheckUpdate()).toBeNull()
  })
  it('treats offline and rate-limited checks as nothing found', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const api = await fresh()
    expect(await api.autoCheckUpdate()).toBeNull()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }))
    expect(await (await fresh()).autoCheckUpdate()).toBeNull()
  })
})
