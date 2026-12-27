import dayjs from 'dayjs'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
} from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { Streamdown } from 'streamdown'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { RunningDownloadsError, type UpdateStatus } from '@/lib/updates/updates'
import { useUpdates } from '@/modules/updates/updates.hooks'

const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`

const formatWhen = (iso: string | null) =>
  iso ? dayjs(iso).format('MMM D, YYYY h:mm A') : 'never'

function summary(status: UpdateStatus): string {
  if (status.available === true) return `Roo ${status.latest} is available.`
  if (status.available === false) return 'Roo is up to date.'
  return 'Update status is unknown.'
}

/**
 * Settings page for Roo's own updater: the installed version, a manual check,
 * the latest release's notes, and a Download & install flow with progress.
 * A failed check says so plainly instead of claiming Roo is up to date.
 *
 * @public
 */
export const UpdatesPage: FC = () => {
  const { status, isLoading, error, check, download, install, installing } =
    useUpdates()
  // Set by "Download & install": once the verified download is ready, the
  // install starts without a second click, since that is what was asked for.
  const [installWhenReady, setInstallWhenReady] = useState(false)

  const phase = status?.download.phase
  const downloadForLatest = status?.download.version === status?.latest
  const readyForLatest = phase === 'ready' && downloadForLatest

  useEffect(() => {
    if (!installWhenReady) return
    if (phase === 'failed' && !download.isPending) {
      setInstallWhenReady(false)
      return
    }
    if (readyForLatest) {
      setInstallWhenReady(false)
      install.mutate({})
      return
    }
    if (phase === 'ready' && !downloadForLatest && !download.isPending) {
      // A newer release appeared while the older one was downloading: fetch
      // the one that is current now, then install it as asked.
      download.mutate(undefined, { onError: () => setInstallWhenReady(false) })
    }
  }, [
    installWhenReady,
    phase,
    readyForLatest,
    downloadForLatest,
    download,
    install,
  ])

  const startDownloadAndInstall = () => {
    if (readyForLatest) {
      install.mutate({})
      return
    }
    setInstallWhenReady(true)
    download.mutate(undefined, { onError: () => setInstallWhenReady(false) })
  }

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Updates</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Roo checks its GitHub releases when the browser starts and every six
          hours. Installing replaces the app only; your profile, conversations
          and settings stay where they are.
        </p>
      </div>

      {error && (
        <p className="text-destructive text-sm">
          Could not reach Roo's local server: {error.message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Version</CardTitle>
          <CardDescription>
            {isLoading
              ? 'Checking…'
              : status
                ? `${summary(status)} Last checked ${formatWhen(status.checkedAt)}.`
                : 'Update status is unknown.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>
              Installed:{' '}
              <span className="font-medium">
                {status?.current ?? 'unknown'}
              </span>
            </span>
            {status?.latest && (
              <span>
                Latest: <span className="font-medium">{status.latest}</span>
              </span>
            )}
            {status?.available === true && <Badge>Update available</Badge>}
            {status?.available === false && (
              <Badge variant="secondary">
                <CheckCircle2 className="mr-1 h-3 w-3" />
                Up to date
              </Badge>
            )}
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              // A failed first load leaves no status: Check now is the retry.
              disabled={isLoading || check.isPending}
              onClick={() => check.mutate()}
            >
              <RefreshCw
                className={check.isPending ? 'animate-spin' : undefined}
              />
              Check now
            </Button>
          </div>

          {status?.error && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <div>
                <p className="font-medium">
                  {status.errorKind === 'unsupported_platform'
                    ? 'This update cannot be installed here.'
                    : "Couldn't check for updates."}
                </p>
                <p className="text-muted-foreground">{status.error}</p>
              </div>
            </div>
          )}
          {check.error && (
            <p className="text-destructive text-sm">
              Check failed: {check.error.message}
            </p>
          )}

          {status?.available !== false &&
            status?.install.lastResult?.result === 'failed' && (
              <p className="text-destructive text-sm">
                The last update attempt failed (
                {status.install.lastResult.reason}
                ). The previous version was kept.
              </p>
            )}
        </CardContent>
      </Card>

      {status?.available === true && (
        <ReleaseCard
          status={status}
          updates={{ download, install, installing }}
          readyForLatest={readyForLatest}
          onDownloadAndInstall={startDownloadAndInstall}
        />
      )}
    </div>
  )
}

interface ReleaseCardProps {
  status: UpdateStatus
  updates: Pick<
    ReturnType<typeof useUpdates>,
    'download' | 'install' | 'installing'
  >
  readyForLatest: boolean
  onDownloadAndInstall: () => void
}

/** Notes, progress and the install button for the newer release. */
const ReleaseCard: FC<ReleaseCardProps> = ({
  status,
  updates: { download, install, installing },
  readyForLatest,
  onDownloadAndInstall,
}) => {
  const phase = status.download.phase
  const forLatest = status.download.version === status.latest
  const busyError = install.error?.message.includes('busy')
  const downloadsError = install.error instanceof RunningDownloadsError
  const percent =
    status.download.total > 0
      ? Math.round((status.download.received / status.download.total) * 100)
      : 0

  return (
    <Card>
      <CardHeader>
        <CardTitle>{status.releaseName ?? `Roo ${status.latest}`}</CardTitle>
        <CardDescription>
          {status.publishedAt
            ? `Published ${formatWhen(status.publishedAt)}`
            : 'Release notes'}
          {status.releaseUrl && (
            <a
              href={status.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-2 inline-flex items-center gap-1 underline"
            >
              View on GitHub <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {status.notes ? (
          <div className="max-h-80 overflow-y-auto rounded-md border p-3 text-sm">
            <Streamdown>{status.notes}</Streamdown>
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">
            This release has no notes.
          </p>
        )}

        {status.asset && (
          <p className="text-muted-foreground text-xs">
            {status.asset.name} · {formatBytes(status.asset.size)}
            {status.asset.sha256
              ? ' · SHA-256 checked after download'
              : ' · size checked after download'}
          </p>
        )}

        {phase === 'downloading' && forLatest && (
          <div className="space-y-1">
            <Progress value={percent} />
            <p className="text-muted-foreground text-xs">
              Downloading… {percent}% ({formatBytes(status.download.received)}{' '}
              of {formatBytes(status.download.total)})
            </p>
          </div>
        )}
        {phase === 'ready' && !forLatest && status.download.version && (
          <p className="text-muted-foreground text-sm">
            Roo {status.download.version} was downloaded, but Roo{' '}
            {status.latest} is available now.
          </p>
        )}
        {phase === 'failed' && forLatest && status.download.error && (
          <p className="text-destructive text-sm">
            Download failed: {status.download.error}
          </p>
        )}
        {download.error && (
          <p className="text-destructive text-sm">{download.error.message}</p>
        )}

        {!status.install.supported && status.install.reason && (
          <p className="text-muted-foreground text-sm">
            {status.install.reason} Install it from the GitHub release instead.
          </p>
        )}

        {installing ? (
          <p className="text-sm">
            Installing… Roo will quit and reopen on the new version in a moment.
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={
                !status.asset ||
                !status.install.supported ||
                (phase === 'downloading' && forLatest) ||
                download.isPending ||
                install.isPending
              }
              onClick={onDownloadAndInstall}
            >
              <Download />
              {readyForLatest ? 'Install and restart' : 'Download & install'}
            </Button>
            {(busyError || downloadsError) && (
              <Button
                variant="outline"
                // Accepting that downloads stop says nothing about a busy agent.
                onClick={() =>
                  install.mutate({
                    ...install.variables,
                    ...(busyError ? { force: true } : { stopDownloads: true }),
                  })
                }
              >
                Install anyway
              </Button>
            )}
          </div>
        )}
        {install.error && (
          <p className="text-destructive text-sm">{install.error.message}</p>
        )}
      </CardContent>
    </Card>
  )
}
