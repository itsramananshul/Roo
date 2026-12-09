import { CheckCircle2, Mic, ShieldAlert } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  type MicPermissionState,
  openMicSiteSettings,
  watchMicPermission,
} from '@/lib/voice/micPermission'

/**
 * The one-time microphone grant for the side panel.
 *
 * Chrome cannot show its permission prompt inside a side panel, so the panel
 * opens this extension page in a tab. The grant made here belongs to the
 * extension's origin, which the panel shares, so voice input works there from
 * then on. Requesting only on a click keeps the prompt tied to a user action.
 */
export const MicPermissionPage: FC = () => {
  const [state, setState] = useState<MicPermissionState>('unknown')
  const [asking, setAsking] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => watchMicPermission(setState), [])

  const ask = async () => {
    setAsking(true)
    setFailure(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of stream.getTracks()) track.stop()
    } catch (error) {
      const name = error instanceof DOMException ? error.name : ''
      setFailure(
        name === 'NotFoundError'
          ? 'No microphone was found. Connect one and try again.'
          : 'The microphone wasn’t allowed.',
      )
    } finally {
      setAsking(false)
    }
  }

  const closeTab = () => {
    void chrome.tabs.getCurrent().then((tab) => {
      if (tab?.id !== undefined) void chrome.tabs.remove(tab.id)
    })
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mic className="size-5" /> Allow Roo to use your microphone
          </CardTitle>
          <CardDescription>
            Voice input records in Roo’s side panel, where Chrome can’t ask for
            permission. Allow it once here and the side panel can use it from
            now on. Roo only listens while you hold the mic or your shortcut.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {state === 'granted' ? (
            <>
              <p className="flex items-center gap-2 font-medium text-green-600 dark:text-green-500">
                <CheckCircle2 className="size-4" /> Microphone allowed.
              </p>
              <p className="text-muted-foreground">
                Go back to the side panel and hold the mic button, or your
                hold-to-talk shortcut.
              </p>
              <Button onClick={closeTab}>Close this tab</Button>
            </>
          ) : state === 'denied' ? (
            <>
              <p className="flex items-center gap-2 font-medium text-destructive">
                <ShieldAlert className="size-4" /> The microphone is blocked for
                Roo.
              </p>
              <p className="text-muted-foreground">
                Chrome won’t ask again once it is blocked. Open Roo’s site
                settings, set Microphone to Allow, then return to the side
                panel.
              </p>
              <Button onClick={openMicSiteSettings}>Open site settings</Button>
            </>
          ) : (
            <>
              <Button onClick={() => void ask()} disabled={asking}>
                <Mic className="size-4" />
                {asking ? 'Waiting for your answer…' : 'Allow microphone'}
              </Button>
              <p className="text-muted-foreground">
                When Chrome asks, choose{' '}
                <strong>Allow while visiting the site</strong>. “Allow this
                time” lasts only for this tab and won’t reach the side panel.
              </p>
              {failure && <p className="text-destructive">{failure}</p>}
            </>
          )}
        </CardContent>
      </Card>
    </main>
  )
}
