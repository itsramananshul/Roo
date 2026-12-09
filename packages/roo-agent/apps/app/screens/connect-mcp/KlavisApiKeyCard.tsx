import { KeyRound, Loader2 } from 'lucide-react'
import { type FC, type FormEvent, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { logError } from '@/lib/log-error'
import { useKlavisApiKey } from '@/modules/mcp/klavis-api-key.hooks'

const KLAVIS_SIGNUP_URL = 'https://www.klavis.ai'

/**
 * Built-in apps work out of the box through the built-in connection. A user
 * who saves their own Klavis key connects through their own account instead.
 */
export const KlavisApiKeyCard: FC = () => {
  const { status, save, clear } = useKlavisApiKey()
  const [draft, setDraft] = useState('')

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    save.mutate(draft, {
      onSuccess: () => {
        setDraft('')
        toast.success('Klavis API key saved')
      },
      onError: (error) => {
        toast.error(error.message)
        logError(error)
      },
    })
  }

  const onRemove = () => {
    clear.mutate(undefined, {
      onError: (error) => {
        toast.error('Could not remove the Klavis API key')
        logError(error)
      },
    })
  }

  const data = status.data
  const connectionError =
    data?.status.state === 'unavailable' ? data.status.error : undefined

  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
      <div className="flex items-start gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-orange)]/10">
          <KeyRound className="h-5 w-5 text-[var(--accent-orange)]" />
        </div>
        <div className="flex-1 space-y-3">
          <div>
            <h3 className="font-semibold text-lg">Klavis API key (optional)</h3>
            <p className="text-muted-foreground text-sm">
              Built-in apps work without a key through the built-in connection.
              To use your own Klavis account instead, create a key at{' '}
              <a
                href={KLAVIS_SIGNUP_URL}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                klavis.ai
              </a>{' '}
              and add it here.
            </p>
          </div>

          {status.isLoading ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          ) : status.isError ? (
            <p className="text-destructive text-sm">
              Could not read the Klavis key status from the local server.
            </p>
          ) : data?.configured ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm">
                {data.source === 'env'
                  ? 'Using the key from ROO_KLAVIS_API_KEY.'
                  : 'Your Klavis API key is saved.'}
              </p>
              {data.source === 'settings' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={onRemove}
                  disabled={clear.isPending}
                >
                  Remove key
                </Button>
              )}
              {connectionError && (
                <p className="w-full text-destructive text-sm">
                  Klavis did not accept the connection: {connectionError}
                </p>
              )}
            </div>
          ) : (
            <form onSubmit={onSubmit} className="flex flex-wrap gap-2">
              {connectionError && (
                <p className="w-full text-destructive text-sm">
                  The built-in connection is not responding: {connectionError}
                </p>
              )}
              <Input
                type="password"
                autoComplete="off"
                placeholder="Paste your Klavis API key"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                className="min-w-64 flex-1"
              />
              <Button type="submit" disabled={!draft.trim() || save.isPending}>
                {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Save key
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
