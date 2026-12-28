import { zodResolver } from '@hookform/resolvers/zod'
import { KeyRound, Trash2 } from 'lucide-react'
import type { FC } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod/v3'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { thisComputer } from '@/lib/platform'
import {
  useSavedSessions,
  useSecretsMutations,
  useTotpSettings,
} from '@/modules/secrets/secrets.hooks'

const addKeySchema = z.object({
  site: z
    .string()
    .trim()
    .min(1, 'Enter the site, like github.com')
    .max(253, 'That site name is too long'),
  key: z
    .string()
    .trim()
    .min(16, 'Paste the setup key or otpauth:// link')
    .max(2000, 'That key is too long'),
  label: z.string().trim().max(120, 'Keep the label short').optional(),
})

type AddKeyValues = z.infer<typeof addKeySchema>

const formatDate = (ms: number) => new Date(ms).toLocaleDateString()

/**
 * Two-factor codes (off until turned on) and the site sessions agents saved.
 * Setup keys are typed in here and encrypted by the server; they are never
 * shown again, and the assistant only ever gets the code typed into a page.
 */
export const SecretsCard: FC = () => {
  const { data: totp, error: totpError } = useTotpSettings()
  const { data: sessions, error: sessionsError } = useSavedSessions()
  const { setEnabled, addKey, deleteKey, deleteSession } = useSecretsMutations()
  const form = useForm<AddKeyValues>({
    resolver: zodResolver(addKeySchema),
    defaultValues: { site: '', key: '', label: '' },
  })

  const submit = form.handleSubmit((values) =>
    addKey.mutate(
      { site: values.site, key: values.key, label: values.label || undefined },
      {
        onSuccess: () => form.reset(),
        onError: (error) => form.setError('key', { message: error.message }),
      },
    ),
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" />
          Two-factor codes and saved sessions
        </CardTitle>
        <CardDescription>
          Let the assistant enter authenticator-app codes for sites you choose.
          Off until you turn it on. Keys are encrypted on this device, a code is
          only typed into the saved site over HTTPS, and the assistant never
          sees the key or the code. Anyone who can use {thisComputer()} as you
          can use these keys, so only add sites you are comfortable automating.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {totpError && (
          <p className="text-destructive text-sm">
            Could not load two-factor settings: {totpError.message}
          </p>
        )}
        {totp?.keyProblem && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="break-words">{totp.keyProblem.message}</p>
            </AlertDescription>
          </Alert>
        )}
        {totp?.lockedFiles && (
          <Alert>
            <AlertDescription>
              <p>
                Roo had to make a new encryption key because the old one was
                lost. What was saved with the old key is kept here and opens
                only with that key:
              </p>
              {totp.lockedFiles.map((path) => (
                <p key={path} className="break-all font-mono text-xs">
                  {path}
                </p>
              ))}
              <p>
                If you are sure the old key will not come back, you can remove
                these files and this message goes away.
              </p>
            </AlertDescription>
          </Alert>
        )}
        {totp?.damagedFiles && (
          <Alert variant="destructive">
            <AlertDescription>
              <p>
                The file with your two-factor keys was damaged, so Roo could not
                read the keys in it. Nothing was deleted. The damaged file is
                kept here:
              </p>
              {totp.damagedFiles.map((path) => (
                <p key={path} className="break-all font-mono text-xs">
                  {path}
                </p>
              ))}
              <p>
                Turn on two-factor codes and add your keys again. When you no
                longer need the damaged file, delete it and this message goes
                away.
              </p>
            </AlertDescription>
          </Alert>
        )}
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-medium text-sm">Fill two-factor codes</p>
            <p className="text-muted-foreground text-xs">
              {totp?.keyProblem
                ? 'Your saved keys cannot be opened right now'
                : totp
                  ? `${totp.entries.length} site key${totp.entries.length === 1 ? '' : 's'} saved`
                  : 'Loading…'}
            </p>
          </div>
          <Switch
            aria-label="Fill two-factor codes"
            checked={totp?.enabled ?? false}
            disabled={!totp || setEnabled.isPending}
            onCheckedChange={(enabled) => setEnabled.mutate(enabled)}
          />
        </div>
        {setEnabled.error && (
          <p className="text-destructive text-sm">
            Could not change the setting: {setEnabled.error.message}
          </p>
        )}
        {deleteKey.error && (
          <p className="text-destructive text-sm">
            Could not remove the key: {deleteKey.error.message}
          </p>
        )}

        {totp?.enabled && (
          <>
            {totp.entries.length > 0 && (
              <ul className="divide-y rounded-md border">
                {totp.entries.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-sm">
                        {entry.site}
                        {entry.label ? ` · ${entry.label}` : ''}
                      </p>
                      <p className="text-muted-foreground text-xs">
                        Added {formatDate(entry.createdAt)}
                        {entry.lastUsedAt
                          ? `, last used ${formatDate(entry.lastUsedAt)}`
                          : ', not used yet'}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove the key for ${entry.site}`}
                      disabled={deleteKey.isPending}
                      onClick={() => deleteKey.mutate(entry.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            <Form {...form}>
              <form onSubmit={submit} className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="site"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Site</FormLabel>
                        <FormControl>
                          <Input placeholder="github.com" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="label"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Label (optional)</FormLabel>
                        <FormControl>
                          <Input placeholder="work account" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
                <FormField
                  control={form.control}
                  name="key"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Setup key</FormLabel>
                      <FormControl>
                        <Input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="JBSW Y3DP EHPK 3PXP or otpauth://totp/…"
                          {...field}
                        />
                      </FormControl>
                      <FormDescription>
                        The text key the site shows under its QR code when you
                        set up an authenticator app.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button type="submit" disabled={addKey.isPending}>
                  Save key
                </Button>
              </form>
            </Form>
          </>
        )}

        <div className="space-y-2 border-t pt-4">
          <p className="font-medium text-sm">Saved site sessions</p>
          <p className="text-muted-foreground text-xs">
            Sign-ins the assistant saved (cookies and site storage, encrypted)
            so it can restore them later. Delete any you no longer want kept.
          </p>
          {sessionsError && (
            <p className="text-destructive text-sm">
              Could not load saved sessions: {sessionsError.message}
            </p>
          )}
          {deleteSession.error && (
            <p className="text-destructive text-sm">
              Could not delete the session: {deleteSession.error.message}
            </p>
          )}
          {sessions && sessions.length === 0 && !totp?.keyProblem && (
            <p className="text-muted-foreground text-sm">None saved.</p>
          )}
          {sessions && sessions.length > 0 && (
            <ul className="divide-y rounded-md border">
              {sessions.map((session) => (
                <li
                  key={session.id}
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-sm">
                      {session.name}
                    </p>
                    <p className="truncate text-muted-foreground text-xs">
                      {session.origin} · saved {formatDate(session.createdAt)} ·{' '}
                      {session.cookieCount} cookies
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete the saved session ${session.name}`}
                    disabled={deleteSession.isPending}
                    onClick={() => deleteSession.mutate(session.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
