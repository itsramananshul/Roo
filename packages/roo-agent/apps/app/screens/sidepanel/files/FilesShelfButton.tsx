import {
  AlertCircle,
  Download,
  ExternalLink,
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Loader2,
  Presentation,
  RefreshCw,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { logError } from '@/lib/log-error'
import { rawFileUrl } from '@/modules/chat/message-previews'
import {
  type DownloadsApi,
  downloadFileAndWait,
  type FileIconKind,
  fileIconKind,
  filterShelfFiles,
  formatFileSize,
  formatFileTime,
  type ShelfFilter,
} from './files.helpers'
import { type ShelfFile, useRevealFile, useShelfFiles } from './files.hooks'

/**
 * Header button plus a sheet listing what the agent produced: generated
 * documents and files saved by the `download` tool, newest first. Each file
 * opens in a tab or downloads through the agent server's `/files/raw`, and
 * Reveal shows it in Finder / Explorer.
 */
export const FilesShelfButton: FC<{
  /**
   * Controlled mode: the header's overflow menu owns the open state, so the
   * sheet renders without its own trigger button.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}> = ({ open: controlledOpen, onOpenChange }) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen : uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  return (
    <>
      {!controlled && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          title="Files"
        >
          <FolderOpen className="h-4 w-4" />
          <span className="sr-only">Files</span>
        </button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
          <SheetHeader className="border-b">
            <SheetTitle>Files</SheetTitle>
            <SheetDescription>
              Documents the agent created and files it downloaded.
            </SheetDescription>
          </SheetHeader>
          {open && <FilesShelfBody />}
        </SheetContent>
      </Sheet>
    </>
  )
}

const FilesShelfBody: FC = () => {
  const [filter, setFilter] = useState<ShelfFilter>('all')
  const [showCaptures, setShowCaptures] = useState(false)
  const { data, error, isLoading, isFetching, refetch, baseUrl } =
    useShelfFiles(true)
  const files = filterShelfFiles(data ?? [], filter, showCaptures)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <Tabs
          value={filter}
          onValueChange={(value) => setFilter(value as ShelfFilter)}
        >
          <TabsList className="h-8">
            <TabsTrigger value="all" className="text-xs">
              All
            </TabsTrigger>
            <TabsTrigger value="documents" className="text-xs">
              Created
            </TabsTrigger>
            <TabsTrigger value="downloads" className="text-xs">
              Downloaded
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-1.5">
          <Switch
            id="files-shelf-captures"
            checked={showCaptures}
            onCheckedChange={setShowCaptures}
          />
          <label
            htmlFor="files-shelf-captures"
            className="cursor-pointer text-muted-foreground text-xs"
            title="Show tool scratch output such as page dumps and screenshots"
          >
            Captures
          </label>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => void refetch()}
            title="Refresh"
          >
            <RefreshCw className={isFetching ? 'animate-spin' : undefined} />
            <span className="sr-only">Refresh</span>
          </Button>
        </div>
      </div>

      {isLoading || !baseUrl ? (
        <div className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading files…
        </div>
      ) : error ? (
        <div className="flex items-start gap-2 p-4 text-destructive text-sm">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          {error.message}
        </div>
      ) : files.length === 0 ? (
        <p className="p-4 text-muted-foreground text-sm">
          {data?.length
            ? 'Nothing in this view yet.'
            : 'No files yet. Documents the agent creates and files it downloads appear here.'}
        </p>
      ) : (
        <ul className="styled-scrollbar flex-1 divide-y overflow-y-auto">
          {files.map((file) => (
            <FileRow key={file.path} file={file} baseUrl={baseUrl} />
          ))}
        </ul>
      )}
    </div>
  )
}

const ICONS: Record<FileIconKind, typeof File> = {
  image: FileImage,
  pdf: FileText,
  sheet: FileSpreadsheet,
  slides: Presentation,
  text: FileText,
  file: File,
}

const FileRow: FC<{ file: ShelfFile; baseUrl: string }> = ({
  file,
  baseUrl,
}) => {
  const reveal = useRevealFile()
  const Icon = ICONS[fileIconKind(file)]

  const openInTab = () => {
    void chrome.tabs.create({ url: rawFileUrl(baseUrl, file.path) })
  }

  const download = async () => {
    try {
      await downloadFileAndWait(chrome.downloads as unknown as DownloadsApi, {
        url: rawFileUrl(baseUrl, file.path, { download: true }),
        filename: file.name,
      })
    } catch (error) {
      logError(error, { message: 'Files shelf download failed' })
      toast.error(`Couldn’t download ${file.name}.`)
    }
  }

  const revealInFolder = () => {
    reveal.mutate(file.path, {
      onError: (error) => toast.error(error.message),
    })
  }

  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <Icon className="h-5 w-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-sm" title={file.name}>
          {file.name}
        </p>
        <p className="text-muted-foreground text-xs">
          {formatFileSize(file.size)} · {formatFileTime(file.mtime)}
          {file.kind === 'download' && ' · downloaded'}
        </p>
      </div>
      <div className="flex shrink-0 items-center">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={openInTab}
          title="Open in a new tab"
        >
          <ExternalLink />
          <span className="sr-only">Open {file.name}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void download()}
          title="Download"
        >
          <Download />
          <span className="sr-only">Download {file.name}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={revealInFolder}
          disabled={reveal.isPending}
          title="Show in folder"
        >
          <FolderOpen />
          <span className="sr-only">Show {file.name} in folder</span>
        </Button>
      </div>
    </li>
  )
}
