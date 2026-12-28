import { describe, expect, it } from 'bun:test'
import { APICallError, LoadAPIKeyError } from '@ai-sdk/provider'
import { parseChatErrorEnvelope } from '@roo/shared/schemas/chat-error'
import { RetryError } from 'ai'
import {
  streamErrorLog,
  toChatError,
  toChatErrorText,
} from '../../src/agent/chat-error'
import { isTransientTurnError } from '../../src/api/services/turn-chain'

function apiCallError(
  overrides: Partial<ConstructorParameters<typeof APICallError>[0]> = {},
): APICallError {
  return new APICallError({
    message: 'upstream failed',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    ...overrides,
  })
}

describe('toChatError', () => {
  it('treats a 429 as retryable rate limiting', () => {
    const error = toChatError(
      apiCallError({ message: 'slow down', statusCode: 429 }),
      { provider: 'anthropic' },
    )

    expect(error.code).toBe('rate_limited')
    expect(error.retryable).toBe(true)
  })

  it('treats an exhausted quota as out of credit, not a retryable rate limit', () => {
    const quota = {
      error: {
        message:
          'You exceeded your current quota, please check your plan and billing details.',
        type: 'insufficient_quota',
        param: null,
        code: 'insufficient_quota',
      },
    }
    const error = toChatError(
      apiCallError({
        statusCode: 429,
        message: quota.error.message,
        responseBody: JSON.stringify(quota),
        data: quota,
      }),
      { provider: 'openai' },
    )

    expect(error.code).toBe('quota_exceeded')
    expect(error.title).toBe('Out of credit')
    expect(error.retryable).toBe(false)
    expect(error.statusCode).toBe(429)
    expect(
      isTransientTurnError(
        toChatErrorText(
          apiCallError({
            statusCode: 429,
            message: quota.error.message,
            responseBody: JSON.stringify(quota),
            data: quota,
          }),
          { provider: 'openai' },
        ),
      ),
    ).toBe(false)
  })

  it('keeps retrying a Gemini limit that ends in seconds', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 429,
        message:
          'You exceeded your current quota, please check your plan and billing details. Please retry in 34.07s.',
        responseBody: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
      }),
      { provider: 'google' },
    )
    expect(error.code).toBe('rate_limited')
    expect(error.retryable).toBe(true)
  })

  it('reads Retry-After off the response headers', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: { 'retry-after': '30' },
      }),
    )

    expect(error.retryAfterSeconds).toBe(30)
  })

  it.each([401, 403])('classifies %i as auth failure', (statusCode) => {
    const error = toChatError(
      apiCallError({ message: 'invalid api key', statusCode }),
    )

    expect(error.code).toBe('auth_failed')
    expect(error.retryable).toBe(false)
  })

  it('classifies a 403 content moderation refusal as a content filter', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 403,
        message:
          'Your chosen model requires moderation and your input was flagged',
      }),
      { provider: 'openrouter' },
    )

    expect(error.code).toBe('content_filter')
    expect(error.title).toBe('Content was rejected')
    expect(error.retryable).toBe(false)
  })

  it.each([
    [400, 'Your request was blocked by our moderation system'],
    [400, 'Request stopped by content moderation'],
    [400, '{"error":{"code":"moderation_blocked","message":"Not allowed"}}'],
    [403, 'openai/gpt-5.5 requires moderation on OpenRouter'],
  ])(
    'reads a %i moderation refusal as rejected content: %s',
    (statusCode, message) => {
      expect(toChatError(apiCallError({ statusCode, message })).code).toBe(
        'content_filter',
      )
    },
  )

  it.each([
    [404, 'The model omni-moderation-9 does not exist', 'unknown'],
    [400, "Unknown parameter: 'moderation'.", 'unknown'],
    [400, 'text-moderation-latest was rejected: not a chat model', 'unknown'],
    [
      403,
      'Project does not have access to model omni-moderation-latest',
      'auth_failed',
    ],
  ])(
    'does not take the name of a moderation model for a refusal (%i): %s',
    (statusCode, message, code) => {
      expect(toChatError(apiCallError({ statusCode, message })).code).toBe(
        code as never,
      )
    },
  )

  it('classifies a 403 country refusal on its own, not as an auth failure', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 403,
        message: 'Country, region, or territory not supported',
      }),
      { provider: 'openrouter' },
    )

    expect(error.code).toBe('region_blocked')
    expect(error.title).toBe('Not available in your region')
    expect(error.retryable).toBe(false)
  })

  it('classifies a rejected Google API key carried by a 400 as auth failure', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
          },
        }),
      }),
      { provider: 'google' },
    )

    expect(error.code).toBe('auth_failed')
    expect(error.title).toBe('Authentication failed')
    expect(error.retryable).toBe(false)
  })

  it('classifies an invalid_api_key code on a 400 as auth failure', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: JSON.stringify({
          error: { code: 'invalid_api_key', message: 'Incorrect API key' },
        }),
      }),
      { provider: 'openai-compatible' },
    )

    expect(error.code).toBe('auth_failed')
    expect(error.retryable).toBe(false)
  })

  it('keeps another 400 error its own kind even when it mentions a key', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'content_filter: the prompt mentions an invalid API key',
        data: { error: { code: 'content_filter' } },
      }),
      { provider: 'azure' },
    )

    expect(error.code).toBe('content_filter')
    expect(error.retryable).toBe(false)
  })

  it('classifies 5xx as a transient provider outage', () => {
    const error = toChatError(
      apiCallError({ message: 'overloaded', statusCode: 503 }),
    )

    expect(error.code).toBe('provider_unavailable')
    expect(error.retryable).toBe(true)
  })

  it('unwraps RetryError and classifies the last failure', () => {
    const last = apiCallError({ message: 'still limited', statusCode: 429 })
    const error = toChatError(
      new RetryError({
        message: 'maxRetriesExceeded',
        reason: 'maxRetriesExceeded',
        errors: [last, last],
      }),
      { provider: 'openrouter' },
    )

    expect(error.code).toBe('rate_limited')
    expect(error.statusCode).toBe(429)
  })

  it('classifies provider construction failures as configuration errors', () => {
    const error = toChatError(new Error('Anthropic provider requires apiKey'), {
      provider: 'anthropic',
    })

    expect(error.code).toBe('provider_config')
    expect(error.message).toBe('Anthropic provider requires apiKey')
    expect(error.retryable).toBe(false)
  })

  it('classifies a missing key error from the SDK class', () => {
    const error = toChatError(
      new LoadAPIKeyError({ message: 'OpenAI API key is missing' }),
    )

    expect(error.code).toBe('provider_config')
    expect(error.retryable).toBe(false)
  })

  it('classifies local connection failures', () => {
    const error = toChatError(new TypeError('fetch failed'))

    expect(error.code).toBe('connection_failed')
    expect(error.retryable).toBe(true)
  })

  it('reads Retry-After seconds, milliseconds and HTTP dates', () => {
    const both = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: { 'retry-after': '20', 'retry-after-ms': '20000' },
      }),
    )
    expect(both.retryAfterSeconds).toBe(20)

    const hourBoth = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: {
          'retry-after': '3600',
          'retry-after-ms': '3600000',
        },
      }),
    )
    expect(hourBoth.retryAfterSeconds).toBe(3600)

    const secondsOnly = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: { 'retry-after': '20' },
      }),
    )
    expect(secondsOnly.retryAfterSeconds).toBe(20)

    const msOnly = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: { 'retry-after-ms': '20000' },
      }),
    )
    expect(msOnly.retryAfterSeconds).toBe(20)

    const date = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: {
          'retry-after': new Date(Date.now() + 20_000).toUTCString(),
        },
      }),
    )
    expect(date.retryAfterSeconds).toBe(20)

    const hourDate = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: {
          'retry-after': new Date(Date.now() + 3_600_000).toUTCString(),
        },
      }),
    )
    expect(hourDate.retryAfterSeconds).toBe(3600)

    const zeroMs = toChatError(
      apiCallError({
        statusCode: 429,
        responseHeaders: { 'retry-after': '20', 'retry-after-ms': '0' },
      }),
    )
    expect(zeroMs.retryAfterSeconds).toBe(20)
  })

  it('classifies HTTP 400 context-length refusals from providers', () => {
    const openai = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'context_length_exceeded',
        data: { error: { code: 'context_length_exceeded' } },
      }),
    )
    expect(openai.code).toBe('context_length')
    expect(openai.title).toBe('Conversation too long')
    expect(openai.retryable).toBe(false)

    const anthropic = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'prompt is too long: 210000 tokens > 200000 maximum',
      }),
    )
    expect(anthropic.code).toBe('context_length')
    expect(anthropic.title).toBe('Conversation too long')
    expect(anthropic.retryable).toBe(false)
  })

  it('classifies HTTP 400 content-filter refusals from providers', () => {
    const azure = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: JSON.stringify({
          error: {
            code: 'content_filter',
            message: 'The response was filtered due to the prompt.',
          },
        }),
        data: { error: { code: 'content_filter' } },
      }),
    )
    expect(azure.code).toBe('content_filter')
    expect(azure.title).toBe('Content was rejected')
    expect(azure.retryable).toBe(false)
  })

  it('classifies connection failures the way Bun reports them', () => {
    const refused = toChatError(
      apiCallError({
        message:
          'Cannot connect to API: ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
        isRetryable: true,
      }),
      { provider: 'ollama' },
    )
    expect(refused.code).toBe('connection_failed')
    expect(refused.title).toBe('Connection failed')
    expect(refused.retryable).toBe(true)
    expect(refused.docsUrl).toContain('troubleshooting')

    const closed = toChatError(
      apiCallError({
        message:
          'Cannot connect to API: ECONNRESET: The socket connection was closed unexpectedly.',
        isRetryable: true,
      }),
    )
    expect(closed.code).toBe('connection_failed')

    const dns = toChatError(
      new TypeError('getaddrinfo ENOTFOUND no-such-host.invalid'),
    )
    expect(dns.code).toBe('connection_failed')
    expect(dns.title).toBe('Connection failed')
    expect(dns.retryable).toBe(true)
  })

  it('caps a provider-config message built from a large response body', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: `is required for ${'x'.repeat(50_000)}`,
      }),
    )
    expect(error.code).toBe('provider_config')
    expect(error.message.length).toBeLessThanOrEqual(20_000)
  })

  it('does not treat a 4xx body that mentions a network wording as a connection failure', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 400,
        message: 'Bad Request',
        responseBody: JSON.stringify({
          error: { message: 'Invalid request: network error in upstream' },
        }),
      }),
    )
    expect(error.code).toBe('unknown')
    expect(error.retryable).toBe(false)
  })

  it('falls back to unknown while still carrying the real message', () => {
    const error = toChatError(new Error('something exotic broke'))

    expect(error.code).toBe('unknown')
    expect(error.message).toBe('something exotic broke')
  })

  it('redacts key-shaped tokens out of the user-facing message', () => {
    const error = toChatError(
      apiCallError({
        message: `Incorrect API key provided: sk-${'b'.repeat(40)}`,
        statusCode: 401,
      }),
    )

    expect(error.message).toContain('[REDACTED]')
    expect(error.message).not.toContain('bbbbbbbbbb')
  })

  it('redacts key-shaped tokens out of details', () => {
    const error = toChatError(
      apiCallError({
        message: `rejected key sk-${'a'.repeat(40)} for org`,
        statusCode: 401,
      }),
    )

    expect(error.details).toContain('[REDACTED]')
    expect(error.details).not.toContain('aaaaaaaaaa')
  })

  it('carries the full upstream response body as pretty-printed details', () => {
    const error = toChatError(
      apiCallError({
        message: 'Provider returned error',
        statusCode: 429,
        responseBody: JSON.stringify({
          error: {
            code: 'RATE_LIMITED',
            message: 'Provider returned error',
            metadata: { raw: 'quota 0 of 100 for today' },
          },
        }),
      }),
      { provider: 'openrouter' },
    )

    // The real reason the generic message hid is preserved in details...
    expect(error.details).toContain('quota 0 of 100 for today')
    // ...pretty-printed onto its own lines.
    expect(error.details).toContain('\n')
  })

  it('falls back to structured data.raw when there is no response body', () => {
    const error = toChatError(
      apiCallError({
        message: 'Provider returned error',
        statusCode: 429,
        data: { code: 'RATE_LIMITED', raw: { remaining: 0 } },
      }),
      { provider: 'openrouter' },
    )

    expect(error.details).toContain('remaining')
    expect(error.details).toContain('0')
  })

  it('redacts secrets and bounds a pathological raw body', () => {
    const secret = `sk-${'c'.repeat(40)}`
    const error = toChatError(
      apiCallError({
        statusCode: 500,
        responseBody: JSON.stringify({
          error: { message: `boom ${secret}`, note: 'x'.repeat(30000) },
        }),
      }),
    )

    expect(error.details).toContain('[REDACTED]')
    expect(error.details).not.toContain('cccccccccc')
    // Bounded so a pathological body cannot flood the wire or the card.
    expect((error.details ?? '').length).toBeLessThanOrEqual(20001)
  })

  it('surfaces a plain error message as copyable details', () => {
    const error = toChatError(
      new Error('Anthropic session expired. Please re-login.'),
      { provider: 'anthropic' },
    )

    expect(error.code).toBe('unknown')
    expect(error.details).toContain('session expired')
  })

  it('redacts a JWT sitting inside a non-sensitive field', () => {
    // Assembled from segments so the full token is never a literal in source
    // (scanners match the whole token; the regex sees the runtime value).
    const jwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c',
    ].join('.')
    const error = toChatError(
      apiCallError({
        statusCode: 500,
        responseBody: JSON.stringify({
          error: { message: `auth failed: ${jwt}` },
        }),
      }),
    )

    expect(error.details).toContain('[REDACTED]')
    expect(error.details).not.toContain('eyJhbGci')
  })

  it('redacts a sensitive JSON value by its key on the raw text', () => {
    const error = toChatError(
      apiCallError({
        statusCode: 401,
        responseBody: JSON.stringify({
          access_token: 'ATsecret-value-9f8e7d6c5b4a',
        }),
      }),
    )

    expect(error.details).toContain('[REDACTED]')
    expect(error.details).not.toContain('ATsecret-value')
  })

  it('redacts URL userinfo while keeping the host', () => {
    const password = 'hunter2'.repeat(2)
    const error = toChatError(
      new Error(
        `proxy failed at https://svc:${password}@proxy.internal:8080/v1`,
      ),
    )

    expect(error.details).toContain('[REDACTED]')
    expect(error.details).not.toContain(password)
    // Host stays so the error is still diagnosable.
    expect(error.details).toContain('proxy.internal')
  })

  it('redacts vendor token shapes (Google, Slack)', () => {
    // Prefixes split from bodies so no full token literal appears in source.
    const google = 'AIza'.concat('A'.repeat(35))
    const slack = 'xoxb-'.concat('1234567890-abcdefghijklmnop')
    const error = toChatError(
      apiCallError({
        statusCode: 403,
        responseBody: JSON.stringify({
          error: { message: `google ${google} slack ${slack}` },
        }),
      }),
    )

    expect(error.details).not.toContain(google)
    expect(error.details).not.toContain(slack)
  })
})

describe('toChatErrorText', () => {
  it('round-trips through the shared envelope parser', () => {
    const text = toChatErrorText(
      apiCallError({
        message: 'The provider rejected your credentials',
        statusCode: 401,
      }),
      { provider: 'openrouter' },
    )

    const parsed = parseChatErrorEnvelope(text)

    expect(parsed).not.toBeNull()
    expect(parsed?.code).toBe('auth_failed')
    expect(parsed?.retryable).toBe(false)
    expect(parsed?.provider).toBe('openrouter')
  })

  it('produces a string that is safe to put in errorText', () => {
    const text = toChatErrorText(new Error('boom'))

    expect(typeof text).toBe('string')
    expect(() => JSON.parse(text)).not.toThrow()
  })
})

describe('parseChatErrorEnvelope', () => {
  it('rejects prose', () => {
    expect(parseChatErrorEnvelope('An error occurred.')).toBeNull()
  })

  it('rejects JSON that is not an envelope', () => {
    expect(
      parseChatErrorEnvelope(JSON.stringify({ error: { message: 'hi' } })),
    ).toBeNull()
  })

  it('rejects an unknown code so older clients fall back cleanly', () => {
    expect(
      parseChatErrorEnvelope(
        JSON.stringify({
          error: { code: 'invented_code', title: 'x', message: 'y' },
        }),
      ),
    ).toBeNull()
  })
})

describe('streamErrorLog', () => {
  it('logs the error name and tool name for a malformed tool call', () => {
    const error = Object.assign(
      new Error(
        'Invalid input for tool act: AI_JSONParseError: Text: {"text":"FAKE-PASSWORD-hunter2"',
      ),
      { name: 'AI_InvalidToolInputError', toolName: 'act' },
    )
    const logged = streamErrorLog(error)

    expect(logged).toEqual({
      errorName: 'AI_InvalidToolInputError',
      toolName: 'act',
    })
    expect(JSON.stringify(logged)).not.toContain('FAKE-PASSWORD-hunter2')
  })

  it('does not log the message of a tool that threw', () => {
    const logged = streamErrorLog(
      new TypeError('tool got FAKE-PASSWORD-hunter2'),
    )

    expect(logged).toEqual({ errorName: 'TypeError' })
    expect(JSON.stringify(logged)).not.toContain('FAKE-PASSWORD-hunter2')
  })

  it('redacts a key repeated in a provider error', () => {
    const secret = `sk-${'d'.repeat(40)}`
    const logged = streamErrorLog(
      apiCallError({
        message: `Incorrect API key provided: ${secret}`,
        statusCode: 401,
      }),
    )

    expect(JSON.stringify(logged)).toContain('[REDACTED]')
    expect(JSON.stringify(logged)).not.toContain('dddddddddd')
  })

  it('redacts the configured key by exact match', () => {
    const secret = 'plain-provider-key-42'
    const logged = streamErrorLog(
      apiCallError({
        message: `Provider refused key ${secret}`,
        statusCode: 401,
      }),
      [secret],
    )

    expect(JSON.stringify(logged)).toContain('[REDACTED]')
    expect(JSON.stringify(logged)).not.toContain(secret)
  })
})
