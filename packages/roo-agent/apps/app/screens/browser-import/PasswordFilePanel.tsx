import dayjs from 'dayjs'
import { Check, Copy, KeyRound } from 'lucide-react'
import { type FC, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { logError } from '@/lib/log-error'
import { isMacPlatform } from '@/lib/platform'
import type { PasswordExport } from '@/modules/browser-import/browser-import.api'
import { useDeletePasswordFiles } from '@/modules/browser-import/browser-import.hooks'

export const PASSWORD_MANAGER_SETTINGS_URL =
  'chrome://password-manager/settings'

export const openPasswordManager = () =>
  chrome.tabs.create({ url: PASSWORD_MANAGER_SETTINGS_URL })

/**
 * Walks the user through importing the CSV file the server wrote: open the
 * password manager, pick the file, then delete it here. The server deletes
 * it on its own when the timer runs out or on the next start.
 */
export const PasswordFilePanel: FC<{
  browserName: string
  result: PasswordExport
}> = ({ browserName, result }) => {
  const [copied, setCopied] = useState<string | null>(null)
  const [deleted, setDeleted] = useState(false)
  const deleteFiles = useDeletePasswordFiles()

  const copy = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      setCopied(path)
    } catch (error) {
      logError(error, { message: 'Failed to copy the password file path' })
    }
  }

  const finish = () =>
    deleteFiles.mutate(result.directory, {
      onSuccess: () => setDeleted(true),
    })

  if (deleted) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Check className="size-4" />
        The password file was deleted.
      </p>
    )
  }

  return (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <p className="flex items-center gap-2 font-medium">
        <KeyRound className="size-4" />
        {result.count} {result.count === 1 ? 'password' : 'passwords'} from{' '}
        {browserName} are ready to import
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>Open Roo's password manager and click Import passwords.</li>
        {isMacPlatform() ? (
          <li>
            Click Select file, press{' '}
            <KbdGroup>
              <Kbd>⌘</Kbd>
              <Kbd>⇧</Kbd>
              <Kbd>G</Kbd>
            </KbdGroup>
            , paste the path below and press Return.
          </li>
        ) : (
          <li>
            Click Select file, paste the path below into the File name box and
            press Enter.
          </li>
        )}
        <li>Come back and click Done to delete the file.</li>
      </ol>
      <ul className="space-y-2">
        {result.files.map((path) => (
          <li key={path} className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs">
              {path}
            </code>
            <Button variant="outline" size="sm" onClick={() => copy(path)}>
              {copied === path ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
              Copy path
            </Button>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground text-xs">
        The file holds your passwords unencrypted and only your account can open
        it. Roo deletes it at {dayjs(result.expiresAt).format('h:mm A')} if you
        don't click Done.
        {result.skipped > 0 &&
          ` ${result.skipped} saved entries were left out because they aren't website passwords or couldn't be unlocked.`}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={openPasswordManager}>
          Open password manager
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={finish}
          disabled={deleteFiles.isPending}
        >
          Done, delete the file
        </Button>
      </div>
      {deleteFiles.error && (
        <p className="text-destructive text-xs">
          Could not delete the file: {deleteFiles.error.message}
        </p>
      )}
    </div>
  )
}
