import { Loader2, ShieldAlert } from 'lucide-react'
import { type FC, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { isMacPlatform } from '@/lib/platform'
import type {
  ImportDataType,
  ImportSource,
} from '@/modules/browser-import/browser-import.api'
import {
  type ImportStepResult,
  useDeletePasswordFiles,
  useOpenFullDiskAccess,
  useSourceImport,
} from '@/modules/browser-import/browser-import.hooks'
import {
  openPasswordManager,
  PasswordFileDeleted,
  PasswordFilePanel,
} from './PasswordFilePanel'

const TYPE_LABELS: Record<ImportDataType, string> = {
  bookmarks: 'Bookmarks',
  history: 'History',
  passwords: 'Passwords',
}

const ORDER: ImportDataType[] = ['bookmarks', 'history', 'passwords']

/** Types this page imports for the source (method 'roo' and present). */
const importable = (source: ImportSource) =>
  ORDER.filter(
    (type) => source.data[type].method === 'roo' && source.data[type].available,
  )

function describeResult(result: ImportStepResult): string {
  const label = TYPE_LABELS[result.type]
  if (result.status === 'error') return `${label}: ${result.message}`
  if (result.status === 'ready') return `${label}: file ready, see below.`
  const { added, skipped, failed } = result.counts
  const parts = [`${added} added`]
  if (skipped) parts.push(`${skipped} already here`)
  if (failed) parts.push(`${failed} couldn't be added`)
  return `${label}: ${parts.join(', ')}.`
}

/** Full Disk Access (Safari) or a refused folder, with the fix. */
const AccessNotice: FC<{ source: ImportSource; onRetry: () => void }> = ({
  source,
  onRetry,
}) => {
  const openSettings = useOpenFullDiskAccess()
  const fullDisk = source.accessProblem === 'full-disk-access-required'
  const isMac = isMacPlatform()
  return (
    <div className="space-y-3 rounded-md border border-amber-500/40 p-3 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <ShieldAlert className="size-4" />
        {fullDisk
          ? 'Roo needs Full Disk Access to read Safari'
          : `${isMac ? 'macOS' : 'Windows'} didn't let Roo read ${source.browserName}'s data`}
      </p>
      {!isMac ? (
        <p className="text-muted-foreground">
          Windows refused access to {source.browserName}'s folder. Close{' '}
          {source.browserName}, then click Check again.
        </p>
      ) : fullDisk ? (
        <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
          <li>Open System Settings → Privacy & Security → Full Disk Access.</li>
          <li>
            Turn on Roo (click + to add it from Applications if it's missing).
          </li>
          <li>Quit and reopen Roo if macOS asks, then click Check again.</li>
        </ol>
      ) : (
        <p className="text-muted-foreground">
          If macOS asked whether Roo may access data from other apps, choose
          Allow, then click Check again. You can also turn on Roo under System
          Settings → Privacy & Security → Full Disk Access.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {isMac && (
          <Button
            size="sm"
            onClick={() => openSettings.mutate()}
            disabled={openSettings.isPending}
          >
            Open Full Disk Access settings
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={onRetry}>
          Check again
        </Button>
      </div>
      {openSettings.error && (
        <p className="text-destructive text-xs">{openSettings.error.message}</p>
      )}
    </div>
  )
}

/** Safari's passwords are in the Keychain: the user exports them. */
const SafariPasswordSteps: FC = () => (
  <div className="space-y-2 rounded-md border p-3 text-sm">
    <p className="font-medium">Passwords from Safari</p>
    <p className="text-muted-foreground">
      macOS doesn't let other apps read Safari's passwords, so bring them over
      with a file:
    </p>
    <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
      <li>Open the Passwords app and choose File → Export All Passwords.</li>
      <li>Save the CSV file somewhere you'll find it, like your Desktop.</li>
      <li>
        In Roo's password manager, click Import passwords and pick that file.
      </li>
      <li>Move the CSV file to the Trash and empty it; it isn't encrypted.</li>
    </ol>
    <Button size="sm" variant="outline" onClick={openPasswordManager}>
      Open password manager
    </Button>
  </div>
)

export const ImportSourceCard: FC<{
  source: ImportSource
  historyNote: string
  onRetryDetection: () => void
}> = ({ source, historyNote, onRetryDetection }) => {
  const types = importable(source)
  // History is off by default: it arrives dated today (see historyNote).
  const [selected, setSelected] = useState<Set<ImportDataType>>(
    () => new Set(types.filter((type) => type !== 'history')),
  )
  const { run, progress, results } = useSourceImport(source)
  const deleteFiles = useDeletePasswordFiles()
  const passwordResult = results.find(
    (result) => result.type === 'passwords' && result.status === 'ready',
  )
  const manualPasswords = source.data.passwords.method === 'manual'

  const toggle = (type: ImportDataType, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      if (on) next.add(type)
      else next.delete(type)
      return next
    })

  const title =
    source.profileId === '.' || source.profileId === 'default'
      ? source.browserName
      : `${source.browserName} — ${source.profileName}`

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>
          Bookmarks go into a "{source.importFolderTitle}" folder on your
          bookmarks bar. Importing again only adds what's new.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {source.accessProblem ? (
          <AccessNotice source={source} onRetry={onRetryDetection} />
        ) : (
          <>
            {types.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                Nothing Roo can import was found in this profile.
              </p>
            ) : (
              <div className="space-y-2">
                {types.map((type) => (
                  <label
                    key={type}
                    htmlFor={`${source.id}-${type}`}
                    className="flex items-start gap-2 text-sm"
                  >
                    <Checkbox
                      id={`${source.id}-${type}`}
                      checked={selected.has(type)}
                      disabled={run.isPending}
                      onCheckedChange={(checked) =>
                        toggle(type, checked === true)
                      }
                    />
                    <span>
                      {TYPE_LABELS[type]}
                      {type === 'history' && (
                        <span className="block text-muted-foreground text-xs">
                          {historyNote}
                        </span>
                      )}
                      {type === 'passwords' && (
                        <span className="block text-muted-foreground text-xs">
                          {isMacPlatform()
                            ? `macOS will ask to let Roo use "${source.browserName} Safe Storage" in your Keychain. Choose Allow.`
                            : `Close ${source.browserName} first if it's open. Windows lets Roo unlock them for your account without asking.`}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {types.length > 0 && (
              <Button
                onClick={() => {
                  deleteFiles.reset()
                  run.mutate(ORDER.filter((type) => selected.has(type)))
                }}
                disabled={run.isPending || selected.size === 0}
              >
                {run.isPending && <Loader2 className="size-4 animate-spin" />}
                Import
              </Button>
            )}
            {progress && (
              <p className="text-muted-foreground text-sm">
                Importing {TYPE_LABELS[progress.type].toLowerCase()}
                {progress.done > 0 &&
                  ` (${progress.done}${progress.total ? ` of ${progress.total}` : ''})`}
                …
              </p>
            )}
            {results.length > 0 && (
              <ul className="space-y-1 text-sm">
                {results.map((result) => (
                  <li
                    key={result.type}
                    className={
                      result.status === 'error' ? 'text-destructive' : undefined
                    }
                  >
                    {describeResult(result)}
                  </li>
                ))}
              </ul>
            )}
            {passwordResult?.status === 'ready' ? (
              <PasswordFilePanel
                browserName={source.browserName}
                result={passwordResult.export}
                deleteFiles={deleteFiles}
              />
            ) : (
              deleteFiles.isSuccess && <PasswordFileDeleted />
            )}
          </>
        )}
        {manualPasswords && <SafariPasswordSteps />}
      </CardContent>
    </Card>
  )
}
