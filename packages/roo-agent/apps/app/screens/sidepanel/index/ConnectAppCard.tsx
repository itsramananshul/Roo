import { Check, Plug } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ApiKeyDialog } from '@/components/mcp/ApiKeyDialog'
import { Button } from '@/components/ui/button'
import { declinedAppsStorage } from '@/lib/declined-apps/storage'
import { logError } from '@/lib/log-error'
import { useMcpServers } from '@/lib/mcp/mcpServerStorage'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { useAddManagedServer } from '@/modules/mcp/add-managed-server.hooks'
import { useSubmitApiKey } from '@/modules/mcp/submit-api-key.hooks'
import type { NudgeData } from './getMessageSegments'

type CardPhase = 'choosing' | 'oauth-pending' | 'resolved'

export interface ConnectAppCardProps {
  data: NudgeData
  isLastMessage: boolean
}

export const ConnectAppCard: FC<ConnectAppCardProps> = ({
  data,
  isLastMessage,
}) => {
  const [phase, setPhase] = useState<CardPhase>(
    isLastMessage ? 'choosing' : 'resolved',
  )
  const [connecting, setConnecting] = useState(false)
  const [apiKeyServer, setApiKeyServer] = useState<{
    name: string
    apiKeyUrl: string
  } | null>(null)
  const [resolvedText, setResolvedText] = useState(
    isLastMessage ? '' : `${(data.appName as string) ?? 'App'} suggested`,
  )

  const { sendMessage, steerMessage, status } = useChatSessionContext()
  const sendCardMessage = (text: string) => {
    if (status === 'streaming' || status === 'submitted') {
      if (steerMessage({ text })) return
    }
    sendMessage({ text })
  }
  const { addServer } = useMcpServers()
  const { trigger: addManagedServerMutation } = useAddManagedServer()
  const { trigger: submitApiKeyMutation, isMutating: isSubmittingApiKey } =
    useSubmitApiKey()

  const appName = (data.appName as string) ?? 'App'
  const reason = (data.reason as string) ?? ''

  useEffect(() => {
    if (!isLastMessage && phase !== 'resolved') {
      setPhase('resolved')
    }
  }, [isLastMessage, phase])

  const handleConnect = async () => {
    setConnecting(true)

    try {
      const response = await addManagedServerMutation({
        serverName: appName,
      })

      if (!response.oauthUrl && !response.apiKeyUrl) {
        toast.error(`Failed to connect ${appName}`)
        setConnecting(false)
        return
      }

      if (response.apiKeyUrl) {
        setApiKeyServer({ name: appName, apiKeyUrl: response.apiKeyUrl })
        setConnecting(false)
      } else if (response.oauthUrl) {
        addServer({
          id: Date.now().toString(),
          displayName: appName,
          type: 'managed',
          managedServerName: appName,
          managedServerDescription: '',
        })
        window.open(response.oauthUrl, '_blank')?.focus()
        setConnecting(false)
        setPhase('oauth-pending')
      }
    } catch (e) {
      toast.error(`Failed to connect ${appName}`)
      logError(e)
      setConnecting(false)
    }
  }

  const handleSubmitApiKey = async (apiKey: string) => {
    if (!apiKeyServer) return
    try {
      await submitApiKeyMutation({
        serverName: apiKeyServer.name,
        apiKey,
        apiKeyUrl: apiKeyServer.apiKeyUrl,
      })
      addServer({
        id: Date.now().toString(),
        displayName: appName,
        type: 'managed',
        managedServerName: appName,
        managedServerDescription: '',
      })
      toast.success(`${apiKeyServer.name} connected successfully`)
      setApiKeyServer(null)
      setResolvedText(`Connected ${appName}`)
      setPhase('resolved')
      sendCardMessage(`I've connected ${appName}, continue with the task`)
    } catch (e) {
      toast.error(
        `Failed to connect ${apiKeyServer.name}: ${e instanceof Error ? e.message : 'Unknown error'}`,
      )
      logError(e)
    }
  }

  const handleOAuthComplete = () => {
    setResolvedText(`Connected ${appName}`)
    setPhase('resolved')
    sendCardMessage(`I've connected ${appName}, continue with the task`)
  }

  const handleManual = async () => {
    const current = await declinedAppsStorage.getValue()
    if (!current.includes(appName)) {
      await declinedAppsStorage.setValue([...current, appName])
    }
    setResolvedText(`Continuing without ${appName}`)
    setPhase('resolved')
    sendCardMessage(
      `Continue without connecting ${appName}, do it manually with browser automation`,
    )
  }

  if (phase === 'resolved') {
    return (
      <div className="rounded-lg border border-border/30 bg-muted/30 p-3">
        <div className="flex items-center gap-2 text-muted-foreground text-xs">
          <Check className="h-3.5 w-3.5" />
          <span>{resolvedText}</span>
        </div>
      </div>
    )
  }

  if (phase === 'oauth-pending') {
    return (
      <div className="rounded-lg border border-border/50 bg-card p-4 shadow-sm">
        <div className="flex items-start gap-3">
          <Plug className="h-5 w-5 shrink-0 text-[var(--accent-orange)]" />
          <div>
            <p className="font-medium text-sm">
              Authorize {appName} in the opened tab
            </p>
            <p className="mt-1 text-muted-foreground text-xs">
              Complete the sign-in flow, then click the button below.
            </p>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
            onClick={handleOAuthComplete}
          >
            I've authorized {appName}, continue
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
            onClick={handleManual}
          >
            Skip, do it manually
          </Button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="rounded-lg border border-border/50 bg-card p-4 shadow-sm">
        <div className="flex items-start gap-3">
          <Plug className="h-5 w-5 shrink-0 text-[var(--accent-orange)]" />
          <div>
            <p className="font-medium text-sm">
              Connect {appName} for better results
            </p>
            {reason && (
              <p className="mt-1 text-muted-foreground text-xs">{reason}</p>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
            onClick={handleConnect}
            disabled={connecting}
          >
            {connecting ? 'Connecting...' : `Connect ${appName}`}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            // The margin leaves the button's own padding out of the sum, so at
            // 360 px both choices stay on one line.
            className="-mr-6 h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
            onClick={handleManual}
          >
            Do it manually
          </Button>
        </div>
      </div>

      <ApiKeyDialog
        open={!!apiKeyServer}
        onOpenChange={(open) => {
          if (!open) setApiKeyServer(null)
        }}
        serverName={apiKeyServer?.name ?? ''}
        onSubmit={handleSubmitApiKey}
        isSubmitting={isSubmittingApiKey}
      />
    </>
  )
}
