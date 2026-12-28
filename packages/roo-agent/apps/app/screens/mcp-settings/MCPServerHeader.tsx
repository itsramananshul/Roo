import {
  Check,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Server,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { waitForServerHealth } from './server-health'

export interface MCPServerHeaderProps {
  serverUrl: string | null
  isLoading: boolean
  error: string | null
  onServerRestart?: () => void
}

const DOCS_URL =
  'https://github.com/itsramananshul/Roo/blob/main/docs/roo-as-mcp.mdx'

export const MCPServerHeader: FC<MCPServerHeaderProps> = ({
  serverUrl,
  isLoading,
  error,
  onServerRestart,
}) => {
  const [isCopied, setIsCopied] = useState(false)
  const [isRestarting, setIsRestarting] = useState(false)

  const handleCopy = async () => {
    if (!serverUrl) return
    try {
      await navigator.clipboard.writeText(serverUrl)
      setIsCopied(true)
      setTimeout(() => setIsCopied(false), 2000)
    } catch {
      // Clipboard API failed
    }
  }

  const handleRestart = async () => {
    setIsRestarting(true)
    try {
      const { getRooAdapter } = await import('@/lib/browser/adapter')
      const { BROWSER_PREFS } = await import('@/lib/browser/prefs')
      const adapter = getRooAdapter()
      await adapter.setPref(BROWSER_PREFS.RESTART_SERVER, true)

      const healthy = await waitForServerHealth()
      if (healthy) {
        toast.success('Server restarted successfully')
        onServerRestart?.()
      } else {
        toast.error('Server did not respond. Try restarting the browser.')
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to restart server',
      )
    } finally {
      setIsRestarting(false)
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-6 shadow-sm transition-all hover:shadow-md">
      <div className="flex items-start gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-orange)]/10">
          <Server className="h-6 w-6 text-[var(--accent-orange)]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2">
            <h2 className="font-semibold text-xl">Roo MCP Server</h2>
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 text-muted-foreground text-sm transition-colors hover:text-[var(--accent-orange)]"
            >
              Docs
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
          <p className="mb-6 text-muted-foreground text-sm">
            Connect Roo to MCP clients like Claude Code, Gemini CLI and others.
          </p>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <span className="whitespace-nowrap font-medium text-sm">
              Server URL:
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <div className="wrap-anywhere min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm sm:max-w-md">
                {isLoading ? (
                  <span className="text-muted-foreground">Loading...</span>
                ) : error ? (
                  <span className="text-destructive">{error}</span>
                ) : (
                  <ServerAddress url={serverUrl} />
                )}
              </div>
              <Button
                variant="outline"
                size="icon"
                onClick={handleCopy}
                disabled={!serverUrl || isLoading}
                className="shrink-0"
                title="Copy URL"
              >
                {isCopied ? (
                  <Check className="h-4 w-4 text-green-600" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={handleRestart}
                disabled={isLoading || isRestarting}
                className="shrink-0"
                title="Restart server"
              >
                {isRestarting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Shows the address with its port in one piece when it needs two lines. */
function ServerAddress({ url }: { url: string | null }) {
  const [, host, port, path] = url?.match(/^(.+?)(:\d+)(.*)$/) ?? []
  if (!host) return url
  return (
    <>
      {host}
      <wbr />
      <span className="whitespace-nowrap">{port}</span>
      <wbr />
      {path}
    </>
  )
}
