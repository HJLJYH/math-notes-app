import { Capacitor, PluginListenerHandle, registerPlugin } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'

export const STABLE_PACKAGE = 'com.mathnotes.stable'
export const RELEASE_API = 'https://api.github.com/repos/HJLJYH/math-notes-app/releases/latest'
export const RELEASE_PAGE = 'https://github.com/HJLJYH/math-notes-app/releases/latest'
export interface Update { versionCode: number; version: string; url: string; sha256: string }
export interface DownloadProgress { loaded: number; total: number }
export type UpdatePhase = 'downloading' | 'permission' | 'installing'

interface AppUpdatePlugin {
  canRequestInstall(): Promise<{ allowed: boolean }>
  requestInstallPermission(): Promise<void>
  download(options: { url: string; sha256: string }): Promise<{ cached: boolean }>
  install(options: { url: string; sha256: string }): Promise<void>
  addListener(eventName: 'downloadProgress', listener: (state: DownloadProgress) => void): Promise<PluginListenerHandle> & PluginListenerHandle
}
// Implemented natively in android/app; calling it on the web rejects as unimplemented.
const AppUpdate = registerPlugin<AppUpdatePlugin>('AppUpdate')

export const releaseAssetUrl = (versionCode: number) => `https://github.com/HJLJYH/math-notes-app/releases/download/android-${versionCode}/math-notes.apk`
export const supportsInAppUpdate = () => Capacitor.getPlatform() === 'android'

/** Fails closed: only a well-formed update pointing at this project's own release asset. */
export function assertTrusted(update: Update): void {
  if (!update || !Number.isSafeInteger(update.versionCode) || update.versionCode < 1 || !/^[a-f0-9]{64}$/.test(update.sha256)) throw new Error('更新信息无效')
  if (update.url !== releaseAssetUrl(update.versionCode)) throw new Error('更新链接无效')
}
export function parseRelease(raw: any): Update {
  if (!raw || raw.draft || raw.prerelease || typeof raw.tag_name !== 'string' || !/^android-\d+$/.test(raw.tag_name) || !Array.isArray(raw.assets)) throw new Error('发布信息格式不受支持')
  if (typeof raw.body !== 'string' || !raw.body.includes(`Package: ${STABLE_PACKAGE}`)) throw new Error('发布未声明稳定版包名，已停止更新')
  const code = Number(raw.tag_name.slice(8))
  if (!Number.isSafeInteger(code) || code < 1) throw new Error('发布版本号无效')
  const asset = raw.assets.find((a: any) => a?.name === 'math-notes.apk')
  const url = asset?.browser_download_url
  if (url !== releaseAssetUrl(code)) throw new Error('更新地址不是本项目的可信发布地址')
  const digest = asset?.digest
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('发布缺少GitHub SHA-256摘要，请稍后重试')
  const update = { versionCode: code, version: raw.name || raw.tag_name, url, sha256: digest.slice(7) }
  assertTrusted(update)
  return update
}
export async function checkUpdate(): Promise<{ current: number; update: Update }> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    // Only metadata is fetched, never code; offline the bundled app remains usable.
    const response = await fetch(RELEASE_API, { signal: controller.signal, cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } })
    if (!response.ok) throw new Error(`检查失败 (${response.status})，请联网后重试`)
    const update = parseRelease(await response.json())
    const info = Capacitor.isNativePlatform() ? await App.getInfo() : { build: '0' }
    return { current: Number(info.build), update }
  } finally { clearTimeout(timeout) }
}

let autoCheck: Promise<Update | null> | null = null
/** Once per app launch; any failure resolves to "nothing found" so offline use is never disturbed. */
export function autoCheckUpdate(): Promise<Update | null> {
  if (!autoCheck) autoCheck = checkUpdate().then(result => result.update.versionCode > result.current ? result.update : null).catch(() => null)
  return autoCheck
}

function onceAppResumed(timeoutMs = 10 * 60_000): Promise<void> {
  // Resolves when the activity resumes after the settings screen paused it, or
  // eventually gives up so the UI can never wait forever on settings that never opened.
  return new Promise(resolve => {
    let handle: PluginListenerHandle | undefined
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void handle?.remove()
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    // Registered before settings open, otherwise the resume could be missed.
    void App.addListener('resume', finish).then(registered => {
      handle = registered
      if (settled) void registered.remove()
    }, finish)
  })
}
async function ensureInstallPermission(): Promise<void> {
  if ((await AppUpdate.canRequestInstall()).allowed) return
  const resumed = onceAppResumed()
  await AppUpdate.requestInstallPermission()
  await resumed
  if (!(await AppUpdate.canRequestInstall()).allowed) throw new Error('尚未允许“安装未知应用”。请再次点“立即更新”重新设置')
}

/**
 * Downloads the release into the app cache, verifies it natively, then opens the
 * system installer. Android still asks the user to confirm; nothing installs silently.
 */
export async function runInAppUpdate(update: Update, onPhase: (phase: UpdatePhase) => void, onProgress: (progress: DownloadProgress) => void): Promise<void> {
  assertTrusted(update)
  const options = { url: update.url, sha256: update.sha256 }
  onPhase('downloading')
  const listener = await AppUpdate.addListener('downloadProgress', onProgress)
  try { await AppUpdate.download(options) } finally { await listener.remove() }
  onPhase('permission')
  await ensureInstallPermission()
  onPhase('installing')
  await AppUpdate.install(options)
}
export async function openUpdate(update: Update) {
  // Revalidate even if called with stale/untrusted UI state.
  assertTrusted(update)
  await Browser.open({ url: update.url })
}
