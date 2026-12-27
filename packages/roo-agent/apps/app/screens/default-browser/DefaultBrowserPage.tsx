import { AlertTriangle, CheckCircle2, Globe } from 'lucide-react'
import type { FC } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import type {
  DefaultBrowserStatus,
  MakeDefaultResult,
} from '@/lib/default-browser/default-browser'
import { useDefaultBrowser } from '@/modules/default-browser/default-browser.hooks'

function describe(
  status: DefaultBrowserStatus | undefined,
  failed: boolean,
): string {
  if (!status) {
    return failed ? 'Default browser status is unknown.' : 'Checking…'
  }
  if (!status.supported) return status.reason ?? 'Not available here.'
  if (status.isDefault) return 'Roo is your default browser.'
  return status.currentBrowser
    ? `${status.currentBrowser} is your default browser now.`
    : 'Roo is not your default browser.'
}

function afterAsking(
  result: MakeDefaultResult | undefined,
  status: DefaultBrowserStatus | undefined,
): string | null {
  if (!result || status?.isDefault) return null
  if (result.outcome === 'asked') {
    return 'macOS is asking you to confirm. Choose “Use “Roo”” in its window.'
  }
  if (result.outcome === 'opened-settings') {
    return 'Windows Settings is open on Roo. Click “Set default” there.'
  }
  return null
}

/**
 * Settings > Default browser: makes Roo open the links you click in other
 * apps. The system has the last word: macOS asks for confirmation, and
 * Windows lets you choose only in its own Settings, which Roo opens for you.
 *
 * @public
 */
export const DefaultBrowserPage: FC = () => {
  const { status, isLoading, error, makeDefault } = useDefaultBrowser()
  const hint = afterAsking(makeDefault.data, status)

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Default browser</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Make Roo open the links you click in other apps, like mail, chat and
          documents. Links open in Roo even when it is closed: it starts with
          your profile and its agent, and opens the page.
        </p>
      </div>

      {error && (
        <p className="text-destructive text-sm">
          Could not reach Roo's local server: {error.message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Globe className="h-5 w-5" />
            Links open in
          </CardTitle>
          <CardDescription>
            {isLoading ? 'Checking…' : describe(status, Boolean(error))}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            {status?.isDefault ? (
              <Badge variant="secondary">
                <CheckCircle2 className="mr-1 h-3 w-3" />
                Roo is the default
              </Badge>
            ) : (
              <Button
                disabled={!status?.supported || makeDefault.isPending}
                onClick={() => makeDefault.mutate()}
              >
                Make Roo the default browser
              </Button>
            )}
          </div>
          {hint && <p className="text-muted-foreground text-sm">{hint}</p>}
          {makeDefault.error && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <span>{makeDefault.error.message}</span>
            </div>
          )}
          {status?.supported && status.method === 'system-settings' && (
            <p className="text-muted-foreground text-xs">
              To switch back, choose another browser in Settings › Apps ›
              Default apps.
            </p>
          )}
          {status?.supported && status.method === 'system-prompt' && (
            <p className="text-muted-foreground text-xs">
              To switch back, choose another browser in System Settings ›
              Desktop & Dock › Default web browser.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
