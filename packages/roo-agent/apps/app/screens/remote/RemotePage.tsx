import dayjs from 'dayjs'
import { Laptop, QrCode, Smartphone, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { useRemote } from '@/modules/remote/remote.hooks'

/**
 * Phone control settings: turn LAN access on, pair a phone by QR, and revoke
 * devices. Remote access is off until switched on and every request is
 * bearer-token gated; traffic is plain HTTP on the local network.
 *
 * @public
 */
export const RemotePage = () => {
  const {
    status,
    pairing,
    qrUrl,
    isLoading,
    error,
    setEnabled,
    createPairing,
    revoke,
  } = useRemote()

  const enabled = status?.enabled ?? false

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <div>
        <h1 className="font-semibold text-2xl">Phone control</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          Use this assistant from your phone on the same network. Pair once,
          then the phone sees the same conversations, agents and running tasks.
        </p>
      </div>

      {error && (
        <p className="text-destructive text-sm">
          Could not load remote access: {error.message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Remote access</CardTitle>
          <CardDescription>
            Off by default. While it is on, this computer is reachable from the
            local network over plain HTTP, so only pair devices you trust.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-medium text-sm">Allow paired phones</p>
              <p className="text-muted-foreground text-xs">
                Every phone request needs a device token, and turning this off
                cuts all of them immediately.
              </p>
            </div>
            <Switch
              aria-label="Allow paired phones"
              checked={enabled}
              disabled={isLoading || !status || setEnabled.isPending}
              onCheckedChange={(next) => setEnabled.mutate(next)}
            />
          </div>
          {setEnabled.error && (
            <p className="text-destructive text-sm">
              Could not change remote access: {setEnabled.error.message}
            </p>
          )}
          {enabled && status?.lanUrls.length ? (
            <div className="space-y-1">
              <p className="text-muted-foreground text-xs">Address</p>
              {status.lanUrls.map((url) => (
                <p key={url} className="font-mono text-sm">
                  {url}
                </p>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <QrCode className="size-4" />
            Pair a phone
          </CardTitle>
          <CardDescription>
            Show a code, scan it with the phone camera, and open the page it
            points at. The code works once and expires after five minutes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {pairing && qrUrl ? (
            <div className="flex flex-wrap items-start gap-6">
              <img
                src={qrUrl}
                alt="Pairing QR code"
                width={200}
                height={200}
                className="rounded-lg border bg-white p-2"
              />
              <div className="space-y-2">
                <p className="text-muted-foreground text-xs">Pairing code</p>
                <p className="font-mono font-semibold text-3xl tracking-[0.3em]">
                  {pairing.code}
                </p>
                <p className="text-muted-foreground text-xs">
                  Expires at {dayjs(pairing.expiresAt).format('HH:mm')}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => createPairing.mutate()}
                  disabled={createPairing.isPending}
                >
                  New code
                </Button>
              </div>
            </div>
          ) : (
            <Button
              onClick={() => createPairing.mutate()}
              disabled={!enabled || createPairing.isPending}
              title={enabled ? undefined : 'Enable remote access first'}
            >
              <QrCode className="size-4" />
              Show pairing code
            </Button>
          )}
          {createPairing.error && (
            <p className="text-destructive text-sm">
              {createPairing.error.message}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Paired devices</CardTitle>
          <CardDescription>
            Revoking a device invalidates its token on the next request.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {revoke.error && (
            <p className="mb-3 text-destructive text-sm">
              Could not revoke the device: {revoke.error.message}
            </p>
          )}
          {isLoading ? (
            <p className="text-muted-foreground text-sm">Loading devices…</p>
          ) : status?.devices.length ? (
            <div className="divide-y rounded-xl border">
              {status.devices.map((device) => (
                <div
                  key={device.id}
                  className="flex items-center gap-3 px-4 py-3"
                >
                  <Smartphone className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{device.name}</p>
                    <p className="text-muted-foreground text-xs">
                      Paired {dayjs(device.createdAt).format('D MMM, HH:mm')}
                      {device.lastSeenAt
                        ? ` · last used ${dayjs(device.lastSeenAt).format('D MMM, HH:mm')}`
                        : ''}
                    </p>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Revoke device"
                    disabled={revoke.isPending}
                    onClick={() => revoke.mutate(device.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-3 text-muted-foreground text-sm">
              <Laptop className="size-4" />
              No phones paired yet.
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>How it works</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-muted-foreground text-sm">
          <p>
            The phone page can list conversations and agents, open a chat, send
            a message, watch tool activity and stop a run. It cannot reach any
            other part of the server.
          </p>
          <p>
            Runs stay on this computer, so the browser and the phone can watch
            the same conversation while the agent keeps working.
          </p>
          <Badge variant="outline">LAN only</Badge>
        </CardContent>
      </Card>
    </div>
  )
}
