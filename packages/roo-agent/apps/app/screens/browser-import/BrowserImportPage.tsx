import { Download, RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { isMacPlatform } from '@/lib/platform'
import type { ImportSource } from '@/modules/browser-import/browser-import.api'
import { useImportSources } from '@/modules/browser-import/browser-import.hooks'
import { ImportSourceCard } from './ImportSourceCard'

/** The browser's own importer (Chrome bookmarks, history and passwords). */
const BUILT_IN_IMPORTER_URL = 'chrome://settings/importData'

/**
 * Settings → Import from another browser. Google Chrome goes through the
 * browser's built-in importer, which keeps history dates and saves
 * passwords directly; Safari, Edge, Brave, Comet and Opera go through Roo's
 * own importer (server reads, this page writes). See
 * apps/server/src/lib/browser-import/browsers.ts for the per-type choice.
 *
 * @public
 */
export const BrowserImportPage: FC = () => {
  const { data, error, isLoading, isFetching, refetch } = useImportSources()
  const isMac = isMacPlatform()
  const browserList = isMac
    ? 'Chrome, Safari, Microsoft Edge, Brave, Comet or Opera'
    : 'Microsoft Edge, Chrome, Brave, Comet or Opera'
  const here = isMac ? 'this Mac' : 'this PC'
  const sources = data?.sources ?? []
  const chromeProfiles = sources.filter((source) => source.browser === 'chrome')
  const others = sources.filter((source) => source.browser !== 'chrome')
  const limits = data?.limits ?? { historyEntries: 1000, historyDays: 90 }
  const historyNote = `Your ${limits.historyEntries.toLocaleString()} most-visited pages from the last ${limits.historyDays} days, so they show up as you type in the address bar. Visit dates can't be carried over: they're added as visited today.`

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="font-semibold text-2xl">
            Import from another browser
          </h1>
          <p className="mt-1 text-muted-foreground text-sm">
            Bring your bookmarks, history and saved passwords from {browserList}
            . Roo reads them on {here}; nothing is uploaded.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => refetch()}
          disabled={isFetching}
        >
          <RefreshCw className="size-4" />
          Check again
        </Button>
      </div>

      {error && (
        <p className="text-destructive text-sm">
          Could not look for other browsers: {error.message}
        </p>
      )}
      {isLoading && (
        <p className="text-muted-foreground text-sm">
          Looking for other browsers…
        </p>
      )}
      {data && !data.supported && (
        <p className="text-muted-foreground text-sm">
          Importing from other browsers is available on macOS and Windows.
        </p>
      )}
      {data?.supported && sources.length === 0 && (
        <p className="text-muted-foreground text-sm">
          Roo didn't find {browserList} data on {here}.
        </p>
      )}

      {chromeProfiles.length > 0 && (
        <ChromeCard profiles={chromeProfiles} isMac={isMac} />
      )}
      {others.map((source) => (
        <ImportSourceCard
          key={`${source.id}:${source.accessProblem ?? 'ok'}`}
          source={source}
          historyNote={historyNote}
          onRetryDetection={() => refetch()}
        />
      ))}
    </div>
  )
}

const ChromeCard: FC<{ profiles: ImportSource[]; isMac: boolean }> = ({
  profiles,
  isMac,
}) => (
  <Card>
    <CardHeader>
      <CardTitle>Google Chrome</CardTitle>
      <CardDescription>
        Roo's built-in importer brings Chrome's bookmarks, full history with
        visit dates, and saved passwords straight into Roo. Pick the Chrome
        profile there
        {isMac
          ? '; macOS will ask to let Roo use "Chrome Safe Storage" for passwords.'
          : ". Close Chrome first. Passwords that Chrome locks to itself are skipped; export those from Chrome's password settings and import the file."}
      </CardDescription>
    </CardHeader>
    <CardContent className="space-y-3">
      {profiles.length > 1 && (
        <p className="text-muted-foreground text-sm">
          Profiles found:{' '}
          {profiles.map((profile) => profile.profileName).join(', ')}
        </p>
      )}
      <Button
        onClick={() => chrome.tabs.create({ url: BUILT_IN_IMPORTER_URL })}
      >
        <Download className="size-4" />
        Open Chrome importer
      </Button>
    </CardContent>
  </Card>
)
