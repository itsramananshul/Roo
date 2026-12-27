import {
  type ChatError as ChatErrorEnvelope,
  parseChatErrorEnvelope,
} from '@roo/shared/schemas/chat-error'
import { AlertCircle, RefreshCw } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'

export interface ChatErrorProps {
  error: Error
  onRetry?: () => void
  providerType?: string
}

interface ChatErrorView {
  title: string
  text: string
  url?: string
  linkLabel?: string
  details?: string
  canRetry: boolean
}

/**
 * Copy for codes the extension knows about. The server also sends a title and
 * message, used as-is for codes shipped after this build.
 */
const CODE_COPY: Partial<
  Record<ChatErrorEnvelope['code'], { title: string; linkLabel: string }>
> = {
  rate_limited: { title: 'Rate limited', linkLabel: 'Learn more' },
  auth_failed: {
    title: 'Authentication failed',
    linkLabel: 'Open AI settings',
  },
  provider_config: {
    title: 'Provider not configured',
    linkLabel: 'Open AI settings',
  },
  connection_failed: {
    title: 'Connection failed',
    linkLabel: 'View troubleshooting guide',
  },
  context_length: { title: 'Conversation too long', linkLabel: 'Learn more' },
  content_filter: { title: 'Content was rejected', linkLabel: 'Learn more' },
  provider_unavailable: {
    title: 'Provider unavailable',
    linkLabel: 'Learn more',
  },
}

/**
 * `retryable` says whether the same request may work by itself. These can also
 * work after the user fixed the key, or when the provider refused it once.
 */
const RETRY_BY_HAND: ReadonlySet<ChatErrorEnvelope['code']> = new Set([
  'auth_failed',
  'unknown',
])

const AI_SETTINGS_URL = '/app.html#/settings/ai'

function fromEnvelope(envelope: ChatErrorEnvelope): ChatErrorView {
  const known = CODE_COPY[envelope.code]
  const url =
    envelope.docsUrl ??
    (envelope.code === 'auth_failed' || envelope.code === 'provider_config'
      ? AI_SETTINGS_URL
      : undefined)

  return {
    title: known?.title ?? envelope.title,
    text: envelope.message,
    url,
    linkLabel: known?.linkLabel,
    details: envelope.details,
    canRetry: envelope.retryable || RETRY_BY_HAND.has(envelope.code),
  }
}

/**
 * Fallback for bare strings: client-side fetch failures, an older agent server,
 * or an error raised outside the classifier.
 */
function fromMessage(message: string): ChatErrorView {
  // All chat requests go through the local Roo agent server, so any
  // fetch failure is always a local connection issue.
  if (message.includes('Failed to fetch') || message.includes('fetch failed')) {
    return {
      title: 'Connection failed',
      text: 'Unable to connect to Roo agent. Follow below instructions.',
      url: 'https://github.com/itsramananshul/Roo/blob/main/docs/troubleshooting.mdx',
      linkLabel: 'View troubleshooting guide',
      canRetry: true,
    }
  }

  let text = message
  try {
    const parsed = JSON.parse(message)
    if (parsed?.error?.message) text = parsed.error.message
    // The agent server's own refusals: {"error": "Unknown agent"}.
    else if (typeof parsed?.error === 'string') text = parsed.error
  } catch {}

  return {
    title: 'Something went wrong',
    text: text || 'An unexpected error occurred',
    canRetry: true,
  }
}

/**
 * A web address inside a message. A bracket pair may be part of it; the bracket
 * or punctuation that follows it in the sentence is not.
 */
const URL_IN_TEXT =
  /https?:\/\/(?:\([^\s()<>"]*\)|[^\s()<>"])+(?<![.,;:!?'\]}])/g

/** The message as written, with every address in it clickable. */
function withLinks(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let end = 0
  for (const { 0: url, index } of text.matchAll(URL_IN_TEXT)) {
    nodes.push(
      text.slice(end, index),
      <a
        key={index}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="underline hover:text-foreground"
      >
        {url}
      </a>,
    )
    end = index + url.length
  }
  nodes.push(text.slice(end))
  return nodes
}

function buildView(message: string): ChatErrorView {
  const envelope = parseChatErrorEnvelope(message)
  return envelope ? fromEnvelope(envelope) : fromMessage(message)
}

/** Pretty-print JSON details; leave already-formatted or non-JSON text as-is. */
function formatErrorDetails(details: string): string {
  try {
    return JSON.stringify(JSON.parse(details), null, 2)
  } catch {
    return details
  }
}

export const TryAgainButton: FC<{ onClick?: () => void }> = ({ onClick }) => (
  <Button variant="outline" size="sm" onClick={onClick} className="mt-1 gap-2">
    <RefreshCw className="h-3.5 w-3.5" />
    Try again
  </Button>
)

/** Try again where an error would have it, for a turn that has none. */
export const UnansweredTurn: FC<{ onRetry: () => void }> = ({ onRetry }) => (
  <div className="mx-4 flex flex-col items-center p-4">
    <TryAgainButton onClick={onRetry} />
  </div>
)

export const ChatError: FC<ChatErrorProps> = ({ error, onRetry }) => {
  const [copiedDetails, setCopiedDetails] = useState(false)
  const view = buildView(error.message)

  const canRetry = !!onRetry && view.canRetry

  const detailsText = view.details ? formatErrorDetails(view.details) : ''

  // Copy targets the full string, not the DOM, so the whole error is copied even
  // though the block clips it to a scroll area on screen.
  const copyDetails = async () => {
    if (!detailsText) return
    try {
      await navigator.clipboard.writeText(detailsText)
      setCopiedDetails(true)
      window.setTimeout(() => setCopiedDetails(false), 1500)
    } catch {
      setCopiedDetails(false)
    }
  }

  return (
    <div
      role="alert"
      className="mx-4 flex flex-col items-center justify-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4"
    >
      <div className="flex items-center gap-2 text-muted-foreground">
        <AlertCircle className="h-5 w-5" />
        <span className="font-medium text-sm">{view.title}</span>
      </div>
      <p className="wrap-anywhere text-center text-destructive text-xs">
        {withLinks(view.text)}
      </p>
      {view.url && view.linkLabel && (
        <a
          href={view.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-muted-foreground text-xs underline hover:text-foreground"
        >
          {view.linkLabel}
        </a>
      )}
      {detailsText && detailsText !== view.text && (
        <div className="w-full">
          <div className="mb-1 flex items-center justify-between px-0.5">
            <span className="text-[10px] text-muted-foreground uppercase tracking-wide">
              Full error
            </span>
            <button
              type="button"
              onClick={copyDetails}
              className="text-[10px] text-muted-foreground underline hover:text-foreground"
            >
              {copiedDetails ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted p-2 text-left text-[10px] text-muted-foreground">
            {detailsText}
          </pre>
        </div>
      )}
      {canRetry && <TryAgainButton onClick={onRetry} />}
    </div>
  )
}
