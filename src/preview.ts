import { useEffect, useState } from 'react'
import { FileRecord } from './database'

export const isImage = (file: FileRecord) => file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name)
export const isText = (file: FileRecord) => file.type.startsWith('text/') || /\.(txt|md|csv|json|tex)$/i.test(file.name)
export const isPdf = (file: FileRecord) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
export const isWord = (file: FileRecord) =>
  file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(file.name)
/** The binary .doc format from before Word 2007 has no renderer that runs in the app. */
export const isLegacyWord = (file: FileRecord) => file.type === 'application/msword' || /\.(doc|dot)$/i.test(file.name)
export const MAX_PREVIEW_TEXT = 1024 * 1024

/** Object URL for a Blob, revoked on change/unmount; avoids keeping extra copies in memory. */
export function useObjectUrl(blob: Blob | undefined): string {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!blob) { setUrl(''); return }
    const next = URL.createObjectURL(blob)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [blob])
  return url
}

export function useTextContent(blob: Blob | undefined): { text: string; error: string } {
  const [state, setState] = useState({ text: '', error: '' })
  useEffect(() => {
    let active = true
    setState({ text: '', error: '' })
    if (blob) {
      if (blob.size > MAX_PREVIEW_TEXT) setState({ text: '', error: '文本超过1 MB，请导出后阅读' })
      else {
        const reader = new FileReader()
        reader.onload = () => { if (active) setState({ text: String(reader.result), error: '' }) }
        reader.onerror = () => { if (active) setState({ text: '', error: '文本读取失败，请导出后阅读' }) }
        reader.readAsText(blob)
      }
    }
    return () => { active = false }
  }, [blob])
  return state
}
