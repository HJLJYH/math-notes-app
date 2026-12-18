import { useCallback, useEffect, useState } from 'react'
import { Database } from '../database'
import { firstLaunch } from '../launch'
import { CLIENT_HEADER } from '../serverStore'
import { describeReport, getPairing, lastSyncTime, pair, Pairing, savePairing, syncNow, SyncError, SyncReport } from '../sync'
import type { NoteStore } from '../store'

interface SyncPanelProps {
  store: NoteStore | null
  /** The notes on screen may have changed. */
  onSynced: () => void
}

/** What the computer shows so that a phone can pair, and how to undo it. */
function ComputerSide() {
  const [info, setInfo] = useState<{ code: string; addresses: string[]; dataDirectory: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const call = useCallback(async (route: string, method = 'GET') => {
    const response = await fetch(`api/${route}`, { method, headers: CLIENT_HEADER })
    const data: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new Error((data as { error?: string } | null)?.error || `同步服务返回了错误 ${response.status}。`)
    return data as { code: string; addresses: string[]; dataDirectory: string }
  }, [])
  useEffect(() => { call('pairing').then(setInfo, (reason: Error) => setError(reason.message)) }, [call])
  async function revoke() {
    setBusy(true); setError('')
    try { await call('revoke', 'POST'); setInfo(await call('pairing')) } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败') } finally { setBusy(false) }
  }
  const forPhones = info?.addresses.filter(address => !address.includes('//localhost')).join('　或　')
  return <details className="sync-box" open>
    <summary>电脑同步</summary>
    <div className="sync-body">
      <p>这台电脑的同步服务正在运行：在这里记的笔记可以同步到手机上查看。笔记保存在 <code>{info?.dataDirectory || '…'}</code>。</p>
      {info && <>
        <p>手机连上和电脑相同的网络后，打开手机应用的“电脑同步”，填写：</p>
        <p>地址：<strong className="sync-address">{forPhones || info.addresses[0]}</strong></p>
        <p>配对码：<strong className="sync-code">{info.code}</strong></p>
      </>}
      <button className="btn" disabled={busy || !info} onClick={() => void revoke()}>更换配对码并解除已配对的手机</button>
      {error && <p role="alert" className="sync-error">{error}</p>}
      <p><small>手机第一次连不上时：Windows 弹出的防火墙提示请点“允许”。校园网通常会让设备互相隔离，这时请让电脑连手机的热点，或改用家里的 Wi-Fi。</small></p>
    </div>
  </details>
}

/** Pairing and syncing, as seen on the phone. */
function PhoneSide({ store, onSynced }: { onSynced: () => void; store: NoteStore | null }) {
  const [pairing, setPairing] = useState<Pairing | null>(getPairing)
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [last, setLast] = useState(lastSyncTime)
  const local = store instanceof Database ? store : null
  const forget = () => { savePairing(null); setPairing(null); setLast(0); setError('') }

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setResult('')
    try { await action() } catch (reason) {
      if (reason instanceof SyncError && reason.problem === 'unpaired') forget()
      setError(reason instanceof Error ? reason.message : '同步失败，请重试')
    } finally { setBusy(false); setProgress('') }
  }
  async function synchronize(setting: Pairing) {
    if (!local) return
    const report: SyncReport = await syncNow(local, setting, setProgress)
    setLast(lastSyncTime())
    setResult(describeReport(report))
    onSynced()
  }
  // Quietly bring the notes up to date when the app starts with a paired computer. The panel is
  // mounted again whenever the reader comes back to the list, so the check cannot live in the panel.
  useEffect(() => {
    const setting = getPairing()
    // The notes of this phone open a moment after the page does: only count a launch once they are there.
    if (!setting || !local || !firstLaunch()) return
    void run(() => synchronize(setting))
  }, [local])

  return <details className="sync-box">
    <summary>电脑同步{pairing ? '（已配对）' : ''}</summary>
    <div className="sync-body">
      {pairing ? <>
        <p>已配对：<code>{pairing.url}</code></p>
        <p><small>上次同步：{last ? new Date(last).toLocaleString() : '还没有同步过'}</small></p>
        <button className="btn btn-primary" disabled={busy || !local} onClick={() => void run(() => synchronize(pairing))}>立即同步</button>
        {' '}
        <button className="btn" disabled={busy} onClick={forget}>解除配对</button>
        <p><small>笔记从电脑单向同步到手机，在手机上只能查看。打开应用时会自动同步一次，之后不联网也能看。</small></p>
      </> : <>
        <p>把电脑上记的笔记（含 PDF、Word、图片附件）同步到手机查看。电脑上先运行“启动电脑版笔记”，再填它显示的地址和配对码。</p>
        <input aria-label="电脑地址" className="sync-input" placeholder="例如 192.168.1.5:8788" inputMode="url" autoCapitalize="off" autoCorrect="off" value={address} disabled={busy}
          onChange={event => setAddress(event.target.value)} />
        <input aria-label="配对码" className="sync-input sync-input-code" placeholder="6 位配对码" inputMode="numeric" maxLength={6} value={code} disabled={busy}
          onChange={event => setCode(event.target.value.replace(/\D/g, ''))} />
        <button className="btn btn-primary" disabled={busy || !local || !address.trim() || code.length !== 6}
          onClick={() => void run(async () => setPairing(await pair(address, code)))}>配对</button>
      </>}
      {progress && <p role="status">{progress}</p>}
      {result && <p role="status">{result}</p>}
      {error && <p role="alert" className="sync-error">{error}</p>}
    </div>
  </details>
}

/** Computer side when the app runs on the sync service, phone side everywhere else. */
export default function SyncPanel({ store, onSynced }: SyncPanelProps) {
  return store?.kind === 'server' ? <ComputerSide /> : <PhoneSide store={store} onSynced={onSynced} />
}
