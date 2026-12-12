import { FileRecord } from '../database'
import { isImage, useObjectUrl } from '../preview'

function Thumb({ file, onOpen }: { file: FileRecord; onOpen: () => void }) {
  const url = useObjectUrl(file.data)
  return <button type="button" className="gallery-thumb" aria-label={`预览 ${file.name}`} onClick={onOpen}>
    {url && <img src={url} alt={file.name} draggable={false} />}
  </button>
}

/** Every image attachment of the note at once; tapping one opens it in the viewer. */
export default function AttachmentGallery({ files, onOpen }: { files: FileRecord[]; onOpen: (index: number) => void }) {
  const images = files.map((file, index) => ({ file, index })).filter(entry => isImage(entry.file))
  if (!images.length) return null
  return <div className="gallery" aria-label="图片附件">
    {images.map(({ file, index }) => <Thumb key={file.id} file={file} onOpen={() => onOpen(index)} />)}
  </div>
}
