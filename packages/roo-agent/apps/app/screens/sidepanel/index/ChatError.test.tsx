import { beforeAll, describe, expect, it, mock } from 'bun:test'
import {
  type ChatError as ChatErrorEnvelope,
  serializeChatError,
} from '@roo/shared/schemas/chat-error'
import { type ComponentProps, createElement, type FC } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

type MockButtonProps = ComponentProps<'button'> & {
  variant?: string
  size?: string
}

mock.module('@/components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: MockButtonProps) =>
    createElement('button', { type: 'button', ...props }, children),
}))

let ChatError: FC<{
  error: Error
  onRetry?: () => void
  providerType?: string
}>

beforeAll(async () => {
  ChatError = (await import('./ChatError')).ChatError
})

function renderError(error: Error, providerType = 'openai') {
  return renderToStaticMarkup(
    createElement(ChatError, {
      error,
      onRetry: () => {},
      providerType,
    }),
  )
}

function envelopeError(overrides: Partial<ChatErrorEnvelope> = {}): Error {
  return new Error(
    serializeChatError({
      code: 'unknown',
      title: 'Something went wrong',
      message: 'The model request failed.',
      retryable: true,
      ...overrides,
    }),
  )
}

describe('ChatError legacy string handling', () => {
  it('shows the sentence of a refused request, not its JSON', () => {
    const html = renderError(new Error('{"error":"Unknown agent"}'))

    expect(html).toContain('Unknown agent')
    expect(html).not.toContain('{')
    expect(html).not.toContain('&quot;')
  })

  it('shows retry for connection errors', () => {
    const html = renderError(new Error('Failed to fetch'))

    expect(html).toContain('Try again')
  })

  it('is announced as an alert to screen readers', () => {
    const html = renderError(new Error('Failed to fetch'))
    expect(html).toContain('role="alert"')
  })

  it('surfaces an unrecognised message as-is and still offers retry', () => {
    const html = renderError(new Error('The model request failed.'))

    expect(html).toContain('The model request failed.')
    expect(html).toContain('Try again')
  })
})

describe('ChatError links in the message', () => {
  const USAGE_LIMIT =
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:08 AM."

  const hrefs = (html: string) =>
    [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => match[1])
  const messageText = (html: string) =>
    html
      .match(/<p[^>]*>(.*?)<\/p>/s)?.[1]
      ?.replace(/<[^>]+>/g, '')
      .replaceAll('&#x27;', "'")

  it('keeps the whole sentence and links every address in it', () => {
    const html = renderError(new Error(USAGE_LIMIT))

    expect(messageText(html)).toBe(USAGE_LIMIT)
    expect(hrefs(html)).toEqual([
      'https://chatgpt.com/explore/pro',
      'https://chatgpt.com/settings/usage',
    ])
  })

  it('links an address that ends the message', () => {
    const text =
      'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus'
    const html = renderError(new Error(text))

    expect(messageText(html)).toBe(text)
    expect(hrefs(html)).toEqual(['https://chatgpt.com/explore/plus'])
  })

  it('links addresses in a message from the server', () => {
    const html = renderError(envelopeError({ message: USAGE_LIMIT }))

    expect(messageText(html)).toBe(USAGE_LIMIT)
    expect(hrefs(html)).toHaveLength(2)
  })

  it('leaves the punctuation after an address out of the link', () => {
    for (const [text, href] of [
      ['See https://example.com/a?b=1.', 'https://example.com/a?b=1'],
      ['See [https://example.com/a].', 'https://example.com/a'],
      ['See https://example.com/a_(b).', 'https://example.com/a_(b)'],
    ] as const) {
      const html = renderError(new Error(text))

      expect(messageText(html)).toBe(text)
      expect(hrefs(html)).toEqual([href])
    }
  })

  it('links web addresses only', () => {
    const html = renderError(new Error('Failed: javascript:alert(1) https://'))

    expect(hrefs(html)).toEqual([])
  })
})

describe('ChatError envelope handling', () => {
  it('renders the real reason for a provider refusal and hides retry', () => {
    const html = renderError(
      envelopeError({
        code: 'provider_config',
        title: 'Provider not configured',
        message: 'The model you selected is not available on this key.',
        retryable: false,
        provider: 'openai',
      }),
    )

    expect(html).toContain('Provider not configured')
    expect(html).toContain(
      'The model you selected is not available on this key.',
    )
    expect(html).toContain('Open AI settings')
    expect(html).not.toContain('Try again')
  })

  it('surfaces auth failures with the provider status and a settings link', () => {
    const html = renderError(
      envelopeError({
        code: 'auth_failed',
        title: 'Authentication failed',
        message: 'Incorrect API key provided.',
        retryable: false,
        statusCode: 401,
        provider: 'anthropic',
      }),
      'anthropic',
    )

    expect(html).toContain('Authentication failed')
    expect(html).toContain('Incorrect API key provided.')
    expect(html).toContain('Open AI settings')
    // The message is still there to send once the key is right.
    expect(html).toContain('Try again')
  })

  it('offers retry when the provider refused a request once', () => {
    const html = renderError(
      envelopeError({
        message: 'Bad request',
        retryable: false,
        statusCode: 400,
      }),
    )

    expect(html).toContain('Bad request')
    expect(html).toContain('Try again')
  })

  it('hides retry when the same message can only fail again', () => {
    for (const code of ['context_length', 'content_filter'] as const) {
      const html = renderError(envelopeError({ code, retryable: false }))

      expect(html).not.toContain('Try again')
    }
  })

  it('shows a country refusal without blaming the key', () => {
    const html = renderError(
      envelopeError({
        code: 'region_blocked' as ChatErrorEnvelope['code'],
        title: 'Not available in your region',
        message: 'Country, region, or territory not supported',
        retryable: false,
        statusCode: 403,
      }),
    )

    expect(html).toContain('Not available in your region')
    expect(html).toContain('Country, region, or territory not supported')
    expect(html).not.toContain('Authentication failed')
    expect(html).not.toContain('Open AI settings')
    expect(html).not.toContain('Try again')
  })

  it('shows an exhausted quota without offering retry', () => {
    const html = renderError(
      envelopeError({
        code: 'quota_exceeded' as ChatErrorEnvelope['code'],
        title: 'Out of credit',
        message:
          'You exceeded your current quota, please check your plan and billing details.',
        retryable: false,
        statusCode: 429,
      }),
    )

    expect(html).toContain('Out of credit')
    expect(html).toContain('exceeded your current quota')
    expect(html).not.toContain('Try again')
  })

  it('offers retry for a transient provider outage', () => {
    const html = renderError(
      envelopeError({
        code: 'provider_unavailable',
        title: 'Provider unavailable',
        message: 'The provider returned a server error.',
        retryable: true,
        statusCode: 503,
      }),
    )

    expect(html).toContain('Provider unavailable')
    expect(html).toContain('Try again')
  })

  it('shows the full error always-expanded with a copy control, no toggle', () => {
    const html = renderError(
      envelopeError({
        message: 'The model request failed.',
        details: 'upstream said: connection reset by peer',
      }),
    )

    expect(html).not.toContain('Show details')
    expect(html).toContain('Full error')
    expect(html).toContain('Copy')
    expect(html).toContain('upstream said: connection reset by peer')
  })

  it('renders no full-error block when there is no extra detail', () => {
    const html = renderError(envelopeError({ details: undefined }))

    expect(html).not.toContain('Full error')
  })

  it('suppresses the block when the detail only repeats the message', () => {
    const html = renderError(
      envelopeError({
        message: 'Anthropic session expired. Please re-login.',
        details: 'Anthropic session expired. Please re-login.',
      }),
    )

    // The message already shows the whole error, so no redundant block.
    expect(html).toContain('Anthropic session expired. Please re-login.')
    expect(html).not.toContain('Full error')
  })

  it('keeps the classified message and shows the full server JSON pretty-printed', () => {
    const html = renderError(
      envelopeError({
        code: 'rate_limited',
        title: 'Rate limited',
        message: 'The provider is rate limiting requests.',
        retryable: false,
        provider: 'openrouter',
        details: JSON.stringify({
          error: {
            code: 'RATE_LIMITED',
            metadata: { raw: 'quota 0 of 100' },
          },
        }),
      }),
    )

    // Classified message stays on top...
    expect(html).toContain('The provider is rate limiting requests.')
    // ...and the raw specifics the generic message hid are visible with copy.
    expect(html).not.toContain('Show details')
    expect(html).toContain('Full error')
    expect(html).toContain('Copy')
    expect(html).toContain('RATE_LIMITED')
    expect(html).toContain('quota 0 of 100')
  })

  it('falls back to the server-supplied title for an unknown code', () => {
    const html = renderError(
      envelopeError({
        code: 'unknown',
        title: 'Something went wrong',
        message: 'something exotic broke',
      }),
    )

    expect(html).toContain('something exotic broke')
  })
})
