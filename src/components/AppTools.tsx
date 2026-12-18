import { useState } from 'react'
import type { NoteStore } from '../store'
import { exportBackup, importBackup } from '../backup'
import { DownloadProgress, checkUpdate, openUpdate, runInAppUpdate, supportsInAppUpdate, Update, UpdatePhase } from '../updates'

import SyncPanel from './SyncPanel'

const PHASE_TEXT: Record<UpdatePhase | 'opened', string> = {
  downloading: '正在下载新版本…',
  permission: '已打开系统设置，请把“允许来自此来源的应用”打开，然后返回本应用，会自动继续。',
  installing: '正在打开系统安装界面…',
  opened: '已打开系统安装界面，请点“安装”。如果点了取消，可以稍后再点“立即更新”。',
}
const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`

function UpdateCard({ update, onDismiss }: { update: Update; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<UpdatePhase | 'opened' | null>(null)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const inApp = supportsInAppUpdate()
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试') } finally { setBusy(false) }
  }
  function start() {
    void run(async () => {
      if (!inApp) { await openUpdate(update); setNotice('已打开 GitHub 下载链接。下载后请打开安装包并确认安装。'); return }
      setPhase('downloading'); setProgress(null)
      await runInAppUpdate(update, setPhase, setProgress)
      setPhase('opened')
    })
  }
  const percent = progress && progress.total > 0 ? Math.min(100, Math.round(progress.loaded * 100 / progress.total)) : null
  return <div role="status" style={{ border: '1px solid #4A90E2', borderRadius: 8, padding: 12, marginTop: 12, overflowWrap: 'anywhere' }}>
    <p><strong>发现新版本：{update.version}</strong></p>
    {phase && phase !== 'opened' && <p>{PHASE_TEXT[phase]}</p>}
    {phase === 'downloading' && progress && (progress.total > 0
      ? <p>{percent}%（{megabytes(progress.loaded)} / {megabytes(progress.total)}）</p>
      : <p>已下载 {megabytes(progress.loaded)}</p>)}
    {phase === 'opened' && <p>{PHASE_TEXT.opened}</p>}
    {notice && <p>{notice}</p>}
    {error && <p role="alert" style={{ color: '#b00020' }}>{error}</p>}
    <div>
      <button className="btn btn-primary" disabled={busy} onClick={start}>{inApp ? '立即更新' : '下载安装包'}</button>
      {' '}
      <button className="btn" disabled={busy} onClick={onDismiss}>稍后</button>
      {' '}
      {inApp && !busy && <button className="btn" onClick={() => void run(async () => { await openUpdate(update); setNotice('已打开浏览器下载链接。下载后请打开安装包并确认安装。') })}>用浏览器下载</button>}
    </div>
    <small>安装包来自本项目的 GitHub 发布页，下载后会校验完整性，再由系统校验签名并需要你确认安装。不会上传笔记或附件。</small>
  </div>
}

interface AppToolsProps {
  db: NoteStore | null
  onRestore: () => void
  /** Newer release found by the automatic check at launch, until the user postpones it. */
  autoUpdate: Update | null
  onDismissAutoUpdate: () => void
}

export default function AppTools({ db, onRestore, autoUpdate, onDismissAutoUpdate }: AppToolsProps) {
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [found, setFound] = useState<Update | null>(null)
  const update = found || autoUpdate
  async function run(action: () => Promise<void>) {
    setBusy(true); setStatus(''); setError('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试') } finally { setBusy(false) }
  }
  return <section style={{ padding: 12, background: '#eef5ff', marginBottom: 16 }}>
    {update && <UpdateCard update={update} onDismiss={() => { if (found) setFound(null); else onDismissAutoUpdate() }} />}
    <div>
      <button className="btn" disabled={busy} onClick={() => void run(async () => {
        setFound(null)
        const result = await checkUpdate()
        if (result.update.versionCode > result.current) setFound(result.update)
        else setStatus('当前已是最新版本')
      })}>检查应用更新</button>
      {' '}
      <button className="btn" disabled={busy || !db} onClick={() => void run(async () => { await exportBackup(db!); setStatus('备份已交给系统保存/分享，请在目标应用中确认保存。备份含私人笔记，请妥善保管。') })}>导出本地备份</button>
      {' '}
      <label className="file-upload">导入备份<input aria-label="导入备份" type="file" accept=".json,application/json" disabled={busy || !db} style={{ display: 'none' }} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''
        if (file && confirm('将备份合并为新笔记，不覆盖已有数据。继续？')) void run(async () => { await importBackup(db!, file); onRestore(); setStatus('备份已合并，原有笔记保留。') })
      }} /></label>
    </div>
    {busy && <p role="status">正在处理，请稍候…</p>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" style={{ color: '#b00020' }}>{error}</p>}
    <SyncPanel store={db} onSynced={onRestore} />
    <small>这是独立的“数学笔记稳定版”，可与旧版同时安装，旧版笔记不会自动迁入。应用更新会覆盖安装，笔记和附件都保留；请不要卸载应用或清除应用数据。离线仍可使用全部本地笔记。完整备份附件总量限17 MB，大附件请单独导出。</small>
  </section>
}
