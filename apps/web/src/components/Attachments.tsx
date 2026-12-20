import { useEffect, useRef, useState } from 'react'
import { Download, FileText, X } from 'lucide-react'
import type { Attachment, FileRef } from '@exedra/protocol'
import { formatBytes, t } from '../i18n/index.ts'
import { isPicture, saveFile } from '../lib/attachments.ts'
import { useEngine } from '../lib/hooks.ts'
import { Dialog } from './Dialog.tsx'

interface Place {
  spaceId: string
  channelId: string
}

/** Opens an encrypted image and provides it to an <img> as long as the component is shown. */
function useImage({ spaceId, channelId }: Place, ref: FileRef, type: string, wanted: boolean) {
  const engine = useEngine()
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Messages are decrypted anew from time to time; the id tells whether it is the same file.
  const latest = useRef(ref)
  latest.current = ref

  useEffect(() => {
    if (!wanted) return
    let current: string | null = null
    let stopped = false
    setFailed(false)
    engine.openFile(spaceId, channelId, latest.current).then(
      (content) => {
        if (stopped) return
        current = URL.createObjectURL(new Blob([content as Uint8Array<ArrayBuffer>], { type }))
        setUrl(current)
      },
      () => {
        if (!stopped) setFailed(true)
      },
    )
    return () => {
      stopped = true
      setUrl(null)
      if (current) URL.revokeObjectURL(current)
    }
  }, [engine, spaceId, channelId, ref.id, type, wanted, attempt])

  return { url, failed, retry: () => setAttempt((n) => n + 1) }
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="picture-state" role="alert">
      <span>{t('attachment.failed')}</span>
      <button type="button" className="btn btn-ghost btn-small" onClick={onRetry}>
        {t('attachment.retry')}
      </button>
    </div>
  )
}

function Picture({ place, file, onOpen }: { place: Place; file: Attachment; onOpen: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const shown = file.preview && isPicture(file.preview) ? file.preview : file
  const { url, failed, retry } = useImage(place, shown, shown.type, near)
  const [broken, setBroken] = useState(false)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setNear(true)
      },
      { rootMargin: '600px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const width = file.width ?? 320
  const height = file.height ?? 240
  const scale = Math.min(1, 360 / width, 320 / height)
  return (
    <div
      ref={box}
      className="picture"
      style={{ width: Math.max(64, width * scale), aspectRatio: `${width} / ${height}` }}
    >
      {failed || broken ? (
        <Failed
          onRetry={() => {
            setBroken(false)
            retry()
          }}
        />
      ) : url ? (
        <button
          type="button"
          aria-label={t('attachment.open', { name: file.name })}
          onClick={onOpen}
        >
          <img src={url} alt={file.name} onError={() => setBroken(true)} />
        </button>
      ) : (
        <div className="picture-state" aria-label={t('attachment.loading')} role="img" />
      )}
    </div>
  )
}

function useSave({ spaceId, channelId }: Place, file: Attachment) {
  const engine = useEngine()
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle')
  const save = async () => {
    setState('loading')
    try {
      saveFile(file.name, await engine.openFile(spaceId, channelId, file))
      setState('idle')
    } catch {
      setState('failed')
    }
  }
  return { state, save }
}

function FileCard({ place, file }: { place: Place; file: Attachment }) {
  const { state, save } = useSave(place, file)
  return (
    <div className="file-card">
      <FileText size={20} strokeWidth={1.5} aria-hidden="true" />
      <div className="file-info">
        <span className="file-name">{file.name}</span>
        <span className={`label-md ${state === 'failed' ? 'error-text' : 'muted'}`} role="status">
          {state === 'loading'
            ? t('attachment.loading')
            : state === 'failed'
              ? t('attachment.failed')
              : formatBytes(file.size)}
        </span>
      </div>
      <button
        type="button"
        className="icon-btn"
        aria-label={t('attachment.save', { name: file.name })}
        disabled={state === 'loading'}
        onClick={() => void save()}
      >
        <Download size={18} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </div>
  )
}

function Viewer({ place, file, onClose }: { place: Place; file: Attachment; onClose: () => void }) {
  const { url, failed, retry } = useImage(place, file, file.type, true)
  const { state, save } = useSave(place, file)
  return (
    <Dialog
      title={file.name}
      subtitle={formatBytes(file.size)}
      onClose={onClose}
      wide
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          disabled={state === 'loading'}
          onClick={() => void save()}
        >
          <Download size={16} strokeWidth={1.5} aria-hidden="true" />
          {t('attachment.saveButton')}
        </button>
      }
    >
      <div className="viewer">
        {failed ? (
          <Failed onRetry={retry} />
        ) : url ? (
          <img src={url} alt={file.name} />
        ) : (
          <p className="body-sm muted" role="status">
            {t('attachment.loading')}
          </p>
        )}
      </div>
    </Dialog>
  )
}

/** The files of a sent message. */
export function Attachments({ files, ...place }: Place & { files: Attachment[] }) {
  const [open, setOpen] = useState<Attachment | null>(null)
  return (
    <div className="attachments">
      {files.map((file) =>
        isPicture(file) ? (
          <Picture key={file.id} place={place} file={file} onOpen={() => setOpen(file)} />
        ) : (
          <FileCard key={file.id} place={place} file={file} />
        ),
      )}
      {open ? <Viewer place={place} file={open} onClose={() => setOpen(null)} /> : null}
    </div>
  )
}

const THUMBNAIL_PIXELS = 80

/** Draws a small copy, so that a message full of large photos stays light while it is written. */
function Thumbnail({ file }: { file: File }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [drawn, setDrawn] = useState(false)

  useEffect(() => {
    if (!isPicture(file)) return
    let stopped = false
    createImageBitmap(file).then(
      (image) => {
        const ctx = canvas.current?.getContext('2d')
        if (!stopped && ctx) {
          const edge = Math.min(image.width, image.height)
          const x = (image.width - edge) / 2
          const y = (image.height - edge) / 2
          ctx.clearRect(0, 0, THUMBNAIL_PIXELS, THUMBNAIL_PIXELS)
          ctx.drawImage(image, x, y, edge, edge, 0, 0, THUMBNAIL_PIXELS, THUMBNAIL_PIXELS)
          setDrawn(true)
        }
        image.close()
      },
      // Not an image after all; the symbol stays.
      () => undefined,
    )
    return () => {
      stopped = true
      setDrawn(false)
    }
  }, [file])

  return (
    <>
      <canvas
        ref={canvas}
        width={THUMBNAIL_PIXELS}
        height={THUMBNAIL_PIXELS}
        hidden={!drawn}
        aria-hidden="true"
      />
      {drawn ? null : <FileText size={20} strokeWidth={1.5} aria-hidden="true" />}
    </>
  )
}

/** The files chosen for the message that is being written. */
export function ChosenFiles({
  files,
  disabled,
  onRemove,
}: {
  files: File[]
  disabled: boolean
  onRemove: (file: File) => void
}) {
  return (
    <ul className="chosen-files" aria-label={t('attachment.list')}>
      {files.map((file, i) => (
        <li key={`${i}:${file.name}:${file.size}`}>
          <Thumbnail file={file} />
          <div className="file-info">
            <span className="file-name">{file.name}</span>
            <span className="label-md muted">{formatBytes(file.size)}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('attachment.remove', { name: file.name })}
            disabled={disabled}
            onClick={() => onRemove(file)}
          >
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}
