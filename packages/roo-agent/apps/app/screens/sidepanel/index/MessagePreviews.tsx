import { useQuery } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import {
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Loader2,
} from 'lucide-react'
import {
  type ComponentProps,
  type FC,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
} from 'react'
import { localPathFromLinkId } from '@/lib/markdown-local-links'
import {
  CHAT_PLATFORM_QUERY_KEYS,
  useAgentBaseUrl,
} from '@/modules/chat/chat-platform-queries'
import {
  checkLocalFile,
  findFilePartTargets,
  findTextPreviewTargets,
  localFileNote,
  MAX_PREVIEWS_PER_MESSAGE,
  openableBlobFromDataUrl,
  PREVIEW_UNAVAILABLE,
  type PreviewTarget,
  parseDelimited,
  pdfBlobFromDataUrl,
  previewUrl,
  rawFileUrl,
  resolveLocalHref,
} from '@/modules/chat/message-previews'

/**
 * Inline previews under a message: images, an embedded PDF viewer, a small
 * scrollable table for CSV/TSV, and Open/Download cards for office files.
 * Local paths are loaded through the agent server's `/files/raw` endpoint.
 */

/** Bytes of a CSV read for the preview; the table shows the first rows. */
const MAX_CSV_PREVIEW_BYTES = 256 * 1024
const MAX_CSV_ROWS = 50

export const MessagePreviews: FC<{ message: UIMessage; text: string }> = ({
  message,
  text,
}) => {
  const fileTargets = findFilePartTargets(message)
  const textTargets =
    message.role === 'assistant' ? findTextPreviewTargets(text) : []
  const targets = [...fileTargets, ...textTargets].slice(
    0,
    MAX_PREVIEWS_PER_MESSAGE,
  )
  if (targets.length === 0) return null
  return <MessagePreviewList targets={targets} />
}

const MessagePreviewList: FC<{ targets: PreviewTarget[] }> = ({ targets }) => {
  const baseUrl = useAgentBaseUrl()
  return (
    <div className="flex w-full flex-col gap-2">
      {targets.map((target) => (
        <PreviewItem key={target.key} target={target} baseUrl={baseUrl} />
      ))}
    </div>
  )
}

type Availability =
  | { state: 'checking' }
  | { state: 'available' }
  | { state: 'unavailable'; note: string }

/** Checks a served file before showing controls that would fail on it. */
function useFileAvailability(
  src: string | undefined,
  enabled: boolean,
): Availability {
  const { data } = useQuery({
    queryKey: ['local-file-availability', src],
    queryFn: () => checkLocalFile(src as string),
    enabled: enabled && !!src,
    staleTime: 60_000,
    retry: false,
    // The path comes from chat text and the server address can change.
    meta: { persist: false },
  })
  if (!enabled) return { state: 'available' }
  if (!data) return { state: 'checking' }
  return data.available
    ? { state: 'available' }
    : { state: 'unavailable', note: localFileNote(data.missing) }
}

const PreviewItem: FC<{ target: PreviewTarget; baseUrl?: string }> = ({
  target,
  baseUrl,
}) => {
  const src = previewUrl(target.source, baseUrl)
  const download = previewUrl(target.source, baseUrl, { download: true })
  const isPath = target.source.type === 'path'
  // Pictures and CSV read their answer themselves and fall back on failure.
  const checksFirst = isPath && target.kind !== 'image' && target.kind !== 'csv'
  const availability = useFileAvailability(src, checksFirst && !!src)
  if (!src) return null
  if (checksFirst && availability.state === 'checking') {
    return <FileCard name={target.name} actions={false} />
  }
  if (checksFirst && availability.state === 'unavailable') {
    return (
      <FileCard name={target.name} note={availability.note} actions={false} />
    )
  }
  switch (target.kind) {
    case 'image':
      return <ImagePreview src={src} name={target.name} path={isPath} />
    case 'pdf':
      return (
        <PdfPreview
          src={src}
          name={target.name}
          download={download}
          local={false}
        />
      )
    case 'csv':
      return (
        <CsvPreview
          src={src}
          name={target.name}
          delimiter={target.delimiter ?? ','}
          download={download}
        />
      )
    default:
      return <FileCard src={src} name={target.name} download={download} />
  }
}

/**
 * Chrome will not open a data: URL in a new tab, so "Open" on an attached
 * file turns it into a blob URL on click (typed so HTML or SVG never renders
 * at the extension's origin) and revokes every one it made on unmount.
 */
function useOpenInNewTab() {
  const created = useRef<string[]>([])
  useEffect(
    () => () => {
      for (const url of created.current) URL.revokeObjectURL(url)
      created.current = []
    },
    [],
  )
  return (event: MouseEvent<HTMLAnchorElement>, src: string) => {
    if (!src.startsWith('data:')) return
    event.preventDefault()
    const blob = openableBlobFromDataUrl(src)
    if (!blob) return
    const url = URL.createObjectURL(blob)
    created.current.push(url)
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

const ImagePreview: FC<{ src: string; name: string; path: boolean }> = ({
  src,
  name,
  path,
}) => {
  const [failed, setFailed] = useState<{
    note: string
    hideActions: boolean
  } | null>(null)
  const openInNewTab = useOpenInNewTab()
  if (failed !== null) {
    return (
      <FileCard
        src={failed.hideActions ? undefined : src}
        name={name}
        note={failed.note}
        actions={!failed.hideActions}
      />
    )
  }
  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => openInNewTab(event, src)}
      className="block w-fit max-w-full overflow-hidden rounded-lg border border-border/60"
      title={`Open ${name}`}
    >
      <img
        src={src}
        alt={name}
        loading="lazy"
        onError={() => {
          if (!path) {
            setFailed({ note: PREVIEW_UNAVAILABLE, hideActions: false })
            return
          }
          setFailed({ note: PREVIEW_UNAVAILABLE, hideActions: true })
          checkLocalFile(src).then((check) => {
            setFailed({
              note: check.available
                ? PREVIEW_UNAVAILABLE
                : localFileNote(check.missing),
              hideActions: !check.available,
            })
          })
        }}
        className="max-h-72 max-w-full object-contain"
      />
    </a>
  )
}

/**
 * Data URLs cannot be framed reliably, so they are turned into a blob URL
 * that the browser's PDF viewer accepts inside an iframe. Only bytes that
 * really are a PDF are framed, always as application/pdf: a "*.pdf" holding
 * HTML would otherwise render as a page at the extension's origin.
 * `unavailable` is set when a data URL is not a PDF.
 */
function useFrameableUrl(
  src: string,
  probe: boolean,
): {
  url: string | undefined
  unavailable: 'invalid' | 'unreachable' | undefined
} {
  const isData = src.startsWith('data:')
  const [frame, setFrame] = useState<{
    src: string
    url: string | undefined
    unavailable: 'invalid' | 'unreachable' | undefined
  }>({
    src,
    url: isData || probe ? undefined : src,
    unavailable: undefined,
  })
  useEffect(() => {
    if (isData) {
      const blob = pdfBlobFromDataUrl(src)
      if (!blob) {
        setFrame({ src, url: undefined, unavailable: 'invalid' })
        return
      }
      const objectUrl = URL.createObjectURL(blob)
      setFrame({ src, url: objectUrl, unavailable: undefined })
      return () => URL.revokeObjectURL(objectUrl)
    }
    if (!probe) {
      setFrame({ src, url: src, unavailable: undefined })
      return
    }
    // The server answers a missing or refused file with JSON; an iframe would
    // show that raw error. Check the address loads before framing it.
    let active = true
    const controller = new AbortController()
    setFrame({ src, url: undefined, unavailable: undefined })
    void (async () => {
      try {
        const response = await fetch(src, { signal: controller.signal })
        void response.body?.cancel().catch(() => undefined)
        if (!active) return
        setFrame({
          src,
          url: response.ok ? src : undefined,
          unavailable: response.ok ? undefined : 'unreachable',
        })
      } catch {
        if (active)
          setFrame({ src, url: undefined, unavailable: 'unreachable' })
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [src, isData, probe])
  // A frame state left over from a previous `src` is never shown.
  if (frame.src !== src) {
    return { url: isData || probe ? undefined : src, unavailable: undefined }
  }
  return { url: frame.url, unavailable: frame.unavailable }
}

const PdfPreview: FC<{
  src: string
  name: string
  download?: string
  local?: boolean
}> = ({ src, name, download, local = false }) => {
  const { url: frameUrl, unavailable } = useFrameableUrl(src, local)
  if (unavailable) {
    return (
      <FileCard
        src={src}
        name={name}
        download={download}
        note={
          unavailable === 'invalid' ? 'Not a valid PDF' : 'Preview unavailable'
        }
      />
    )
  }
  return (
    <div className="w-full overflow-hidden rounded-lg border border-border/60">
      <FileHeader name={name} src={frameUrl ?? src} download={download} />
      {frameUrl ? (
        <iframe
          src={frameUrl}
          title={name}
          className="h-96 w-full bg-muted/30"
        />
      ) : (
        <div className="flex h-24 items-center justify-center">
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        </div>
      )}
    </div>
  )
}

class PreviewUnavailableError extends Error {
  constructor(readonly missing: boolean) {
    super(localFileNote(missing))
  }
}

async function fetchCsvPreview(
  src: string,
  delimiter: ',' | '\t',
): Promise<{ rows: string[][]; truncated: boolean }> {
  let response: Response
  try {
    response = await fetch(src)
  } catch {
    throw new PreviewUnavailableError(false)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new PreviewUnavailableError(response.status === 404)
  }
  // Read only the head of the file: a preview never needs a whole export.
  const reader = response.body?.getReader()
  if (!reader) {
    const text = await response.text()
    return {
      rows: parseDelimited(
        text.slice(0, MAX_CSV_PREVIEW_BYTES),
        delimiter,
        MAX_CSV_ROWS + 1,
      ),
      truncated: text.length > MAX_CSV_PREVIEW_BYTES,
    }
  }
  const chunks: Uint8Array[] = []
  let received = 0
  let truncated = false
  while (received < MAX_CSV_PREVIEW_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
  }
  if (received >= MAX_CSV_PREVIEW_BYTES) {
    truncated = true
    await reader.cancel().catch(() => undefined)
  }
  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder().decode(bytes.slice(0, MAX_CSV_PREVIEW_BYTES))
  const rows = parseDelimited(text, delimiter, MAX_CSV_ROWS + 1)
  return { rows, truncated: truncated || rows.length > MAX_CSV_ROWS }
}

const CsvPreview: FC<{
  src: string
  name: string
  delimiter: ',' | '\t'
  download?: string
}> = ({ src, name, delimiter, download }) => {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.filePreview(src),
    queryFn: () => fetchCsvPreview(src, delimiter),
    staleTime: 60_000,
    retry: false,
  })
  if (isError) {
    return (
      <FileCard
        name={name}
        note={
          error instanceof PreviewUnavailableError
            ? localFileNote(error.missing)
            : PREVIEW_UNAVAILABLE
        }
        actions={false}
      />
    )
  }
  const [header, ...body] = data?.rows.slice(0, MAX_CSV_ROWS) ?? []
  return (
    <div className="w-full overflow-hidden rounded-lg border border-border/60">
      <FileHeader name={name} src={src} download={download} icon="sheet" />
      {isLoading || !header ? (
        <div className="flex h-16 items-center justify-center">
          {isLoading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : (
            <span className="text-muted-foreground text-xs">Empty file</span>
          )}
        </div>
      ) : (
        <div className="max-h-64 overflow-auto">
          <table className="w-full border-collapse text-[11px]">
            <thead className="sticky top-0 bg-muted">
              <tr>
                {header.map((cell, index) => (
                  <th
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    key={index}
                    className="whitespace-nowrap border-border/60 border-b px-2 py-1 text-left font-medium"
                  >
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, rowIndex) => (
                <tr
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
                  key={rowIndex}
                  className="odd:bg-muted/30"
                >
                  {row.map((cell, cellIndex) => (
                    <td
                      // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                      key={cellIndex}
                      className="max-w-48 truncate whitespace-nowrap px-2 py-1"
                      title={cell}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {data?.truncated && (
            <p className="px-2 py-1 text-[11px] text-muted-foreground">
              Showing the first {MAX_CSV_ROWS} rows.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

const FileHeader: FC<{
  name: string
  src: string
  download?: string
  icon?: 'sheet' | 'doc'
}> = ({ name, src, download, icon = 'doc' }) => (
  <div className="flex items-center gap-2 border-border/60 border-b bg-muted/40 px-2 py-1 text-xs">
    {icon === 'sheet' ? (
      <FileSpreadsheet className="size-3.5 shrink-0 text-muted-foreground" />
    ) : (
      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
    )}
    <span className="min-w-0 flex-1 truncate font-medium" title={name}>
      {name}
    </span>
    <FileLinks src={src} download={download} />
  </div>
)

const FileCard: FC<{
  src?: string
  name: string
  download?: string
  note?: string
  /** False for a file that cannot be opened, so no dead buttons show. */
  actions?: boolean
}> = ({ src, name, download, note, actions = true }) => (
  <div className="flex w-full max-w-sm items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs">
    <FileText className="size-4 shrink-0 text-muted-foreground" />
    <div className="min-w-0 flex-1">
      <div className="truncate font-medium" title={name}>
        {name}
      </div>
      {note && <div className="text-[11px] text-muted-foreground">{note}</div>}
    </div>
    {actions && src && <FileLinks src={src} download={download} />}
  </div>
)

const FileLinks: FC<{ src: string; download?: string }> = ({
  src,
  download,
}) => {
  const openInNewTab = useOpenInNewTab()
  return (
    <div className="flex shrink-0 items-center gap-1">
      <a
        href={src}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => openInNewTab(event, src)}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        title="Open"
      >
        <ExternalLink className="size-3" />
        Open
      </a>
      {download && (
        <a
          href={download}
          download
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          title="Download"
        >
          <Download className="size-3" />
          Download
        </a>
      )}
    </div>
  )
}

/**
 * Markdown image override so an image the agent writes as a local path
 * (`![chart](/Users/me/chart.png)`) loads through the agent server instead of
 * resolving against the extension's own origin. Web links keep Streamdown's
 * own renderer (and its link-safety handling); local file links become an
 * address in the agent server or, when it refuses the file, plainly show the
 * path instead of a broken tab.
 */
const LocalAwareImage: FC<ComponentProps<'img'> & { node?: unknown }> = ({
  src,
  alt,
  // react-markdown passes its AST node; it is not a DOM attribute.
  node: _node,
  ...props
}) => {
  const baseUrl = useAgentBaseUrl()
  const resolved =
    typeof src === 'string' ? resolveLocalHref(src, baseUrl) : undefined
  return (
    <img
      {...props}
      src={resolved}
      alt={alt ?? ''}
      loading="lazy"
      className="max-h-80 max-w-full rounded-md"
    />
  )
}

const LocalFileAnchor: FC<
  Omit<ComponentProps<'span'>, 'ref'> & { path: string }
> = ({ path, children, ...props }) => {
  const baseUrl = useAgentBaseUrl()
  const href = baseUrl ? rawFileUrl(baseUrl, path) : undefined
  const availability = useFileAvailability(href, !!href)
  if (href && availability.state === 'available') {
    return (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        data-streamdown="link"
        className="wrap-anywhere font-medium text-primary underline"
        title={path}
      >
        {children}
      </a>
    )
  }
  return (
    <span
      {...props}
      className="wrap-anywhere"
      title={availability.state === 'unavailable' ? availability.note : path}
    >
      {children}
    </span>
  )
}

const LocalFileLink: FC<ComponentProps<'span'> & { node?: unknown }> = ({
  // react-markdown passes its AST node; it is not a DOM attribute.
  node: _node,
  id,
  children,
  ...props
}) => {
  const path = localPathFromLinkId(id)
  if (!path) {
    return (
      <span {...props} id={id}>
        {children}
      </span>
    )
  }
  return (
    <LocalFileAnchor path={path} {...props}>
      {children}
    </LocalFileAnchor>
  )
}

/** Stable components map for `MessageResponse` (it memoizes on children). */
export const LOCAL_FILE_MARKDOWN_COMPONENTS = {
  img: LocalAwareImage,
  span: LocalFileLink,
}
