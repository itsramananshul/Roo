/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Classifies a failed LLM turn into the shared ChatError envelope.
 *
 * The AI SDK masks stream errors by default (`onError = () => "An error
 * occurred."`) to avoid leaking server internals. Here the "server" is a
 * loopback process on the user's own machine using the user's own credentials,
 * so the mask costs diagnosis without buying isolation - we classify instead,
 * and keep raw upstream text redacted and capped behind `details`.
 */

import {
  APICallError,
  InvalidPromptError,
  LoadAPIKeyError,
  NoSuchModelError,
} from '@ai-sdk/provider'
import {
  type ChatError,
  serializeChatError,
} from '@roo/shared/schemas/chat-error'
import { RetryError, StreamProviderError } from 'ai'
import { isToolError, toolErrorText, toolNameOfError } from './tool-errors'

export interface ChatErrorContext {
  provider?: string
}

// `details` carries the full scrubbed upstream error so the card can show it and
// the user can copy the whole thing. A credit/quota error's actionable specifics
// live in a JSON body, so a small cut would strip exactly what the user needs.
// Bounded, but large, so a pathological body still cannot flood the wire or card.
const DETAILS_MAX_LENGTH = 20000

/** The card for a chat the model has no room for. */
export const CONTEXT_LENGTH_TITLE = 'Conversation too long'

const CONNECTION_DOCS_URL =
  'https://github.com/itsramananshul/Roo/blob/main/docs/troubleshooting.mdx'

const REDACTED = '[REDACTED]'

/**
 * Value-shaped secrets scrubbed out of the full upstream body before it is shown
 * or copied. Redacting by object key is not enough here: the body is arbitrary
 * text (JSON, HTML, or a plain sentence) and a credential can sit inside a
 * non-sensitive field, so these match on the value's shape. Each entry pairs a
 * pattern with its replacement so URL and JSON-value rules can keep surrounding
 * context. Skewed toward over-redaction: a missed token is copied into a bug
 * report, a false positive only hides a value the user did not need.
 */
const SECRET_PATTERNS: [RegExp, string][] = [
  // Provider API keys (OpenAI/Anthropic/Stripe sk-/pk-/rk-) and AWS access keys.
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  // Bearer tokens and JWTs (three base64url segments).
  [/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, REDACTED],
  // Vendor tokens: GitHub classic + fine-grained, GitLab, Google, Slack.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{22,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}/g, REDACTED],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  // PEM private key blocks.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    REDACTED,
  ],
  // Credentials embedded in a URL (scheme://user:pass@host): keep host, drop userinfo.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s:@/]+@/gi, `$1${REDACTED}@`],
  // Sensitive JSON string values, matched on the raw text so no object parse is needed.
  [
    /("[^"]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential)[^"]*"\s*:\s*)"[^"]*"/gi,
    `$1"${REDACTED}"`,
  ],
]

function redact(text: string): string {
  return SECRET_PATTERNS.reduce(
    (acc, [pattern, replacement]) => acc.replace(pattern, replacement),
    text,
  )
}

/** Scrubs key-shaped secrets, configured secrets and sensitive JSON values out of provider text. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let scrubbed = text
  for (const secret of secrets) {
    if (!secret) continue
    scrubbed = scrubbed.split(secret).join(REDACTED)
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      scrubbed = scrubbed.split(encoded).join(REDACTED)
    }
  }
  return redact(scrubbed)
}

function toDetails(text: string | undefined): string | undefined {
  if (!text) return undefined
  const redacted = redact(text).trim()
  if (!redacted) return undefined
  return redacted.length > DETAILS_MAX_LENGTH
    ? `${redacted.slice(0, DETAILS_MAX_LENGTH)}…`
    : redacted
}

/**
 * The full upstream body is the actionable evidence a generic gateway message
 * hides: OpenRouter-style gateways wrap the real reason in `metadata.raw` while
 * `message` stays vague. Prefer the response body (pretty-printed when it is
 * JSON), then the structured `data.raw`, then the message. Redacted and capped
 * like any other detail.
 */
function upstreamDetails(
  error: APICallError | StreamProviderError,
): string | undefined {
  if (!APICallError.isInstance(error)) return toDetails(error.message)
  if (error.responseBody) {
    try {
      return toDetails(JSON.stringify(JSON.parse(error.responseBody), null, 2))
    } catch {
      return toDetails(error.responseBody)
    }
  }
  const raw = (error.data as { raw?: unknown } | undefined)?.raw
  if (raw !== undefined) {
    return toDetails(JSON.stringify(raw, null, 2))
  }
  return toDetails(error.message)
}

/** Upstream text reaches the user, so it gets the same scrub as `details`. */
function safeMessage(text: string, fallback: string): string {
  const redacted = redact(text).trim()
  return redacted || fallback
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

function retryAfterSeconds(
  error: APICallError | StreamProviderError,
): number | undefined {
  const headers = APICallError.isInstance(error) ? error.responseHeaders : {}
  if (!headers) return waitNamedIn(errorMatchText(error))
  // Same precedence as the AI SDK: milliseconds, then seconds or an HTTP date.
  let milliseconds: number | undefined
  const retryAfterMs = headers['retry-after-ms']
  if (retryAfterMs) {
    const value = Number.parseFloat(retryAfterMs)
    if (Number.isFinite(value) && value > 0) milliseconds = value
  }
  const retryAfter = headers['retry-after']
  if (retryAfter && milliseconds === undefined) {
    const value = Number.parseFloat(retryAfter)
    if (Number.isFinite(value)) {
      milliseconds = value * 1000
    } else {
      const at = Date.parse(retryAfter)
      if (Number.isFinite(at)) milliseconds = at - Date.now()
    }
  }
  if (
    milliseconds === undefined ||
    !Number.isFinite(milliseconds) ||
    milliseconds <= 0
  ) {
    return waitNamedIn(errorMatchText(error))
  }
  return Math.ceil(milliseconds / 1000)
}

/** Google's retryDelay, and "try again in 6m0s" as OpenAI and others say it. */
const NAMED_WAIT =
  /(?:"retryDelay"\s*:\s*"|(?:try again|retry) (?:in|after) )(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\b\s*|(\d+)m(?=\d))?(?:(\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:ond)?s?)?)\b)?/i

/** How many seconds a provider asks to wait in the words of its error. */
export function waitNamedIn(text: string): number | undefined {
  const [, hours, minutes, minutesBefore, amount, unit] =
    NAMED_WAIT.exec(text) ?? []
  const seconds =
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? minutesBefore ?? 0) * 60 +
    Number(amount ?? 0) / (unit?.toLowerCase() === 'ms' ? 1000 : 1)
  return seconds > 0 ? Math.ceil(seconds) : undefined
}

function connectionFailed(
  ctx: ChatErrorContext,
  details: string | undefined,
): ChatError {
  return {
    code: 'connection_failed',
    title: 'Connection failed',
    message:
      'Could not reach the model provider. Check your network connection and any local provider URL.',
    retryable: true,
    provider: ctx.provider,
    docsUrl: CONNECTION_DOCS_URL,
    details,
  }
}

/** The SDK's message only says that reading failed; its cause says why. */
function brokenConnectionDetails(
  error: APICallError | StreamProviderError,
): string | undefined {
  return toDetails(
    error.cause instanceof Error ? error.cause.message : error.message,
  )
}

function fromApiCallError(
  error: APICallError | StreamProviderError,
  ctx: ChatErrorContext,
): ChatError {
  const base = {
    provider: ctx.provider,
    statusCode: error.statusCode,
    details: upstreamDetails(error),
  }
  switch (error.statusCode) {
    case 401:
      return {
        ...base,
        code: 'auth_failed',
        title: 'Authentication failed',
        message: safeMessage(
          error.message,
          'The provider rejected your credentials. Check your API key in AI settings.',
        ),
        retryable: false,
      }
    case 403: {
      const text = errorMatchText(error)
      if (isRegionRefusal(text)) {
        return {
          ...base,
          code: 'region_blocked',
          title: 'Not available in your region',
          message: safeMessage(
            error.message,
            'The provider does not serve your country or region.',
          ),
          retryable: false,
        }
      }
      const matched = fromMessage(text, ctx, false)
      if (matched) return { ...matched, ...base }
      return {
        ...base,
        code: 'auth_failed',
        title: 'Authentication failed',
        message: safeMessage(
          error.message,
          'The provider rejected your credentials. Check your API key in AI settings.',
        ),
        retryable: false,
      }
    }
    case 429:
      // One request larger than the whole limit per minute: no wait helps.
      if (REQUEST_OVER_LIMIT.test(errorMatchText(error))) {
        return tooLong(errorMatchText(error), ctx, base)
      }
      if (isOutOfQuota(errorMatchText(error))) {
        return {
          ...base,
          code: 'quota_exceeded',
          title: 'Out of credit',
          message: safeMessage(
            error.message,
            'Your provider account has no credit or quota left. Check your plan and billing details.',
          ),
          retryable: false,
        }
      }
      return {
        ...base,
        code: 'rate_limited',
        title: 'Rate limited',
        message: safeMessage(
          error.message,
          'The provider is rate limiting requests. Wait a moment and try again.',
        ),
        retryable: true,
        retryAfterSeconds: retryAfterSeconds(error),
      }
    case 413:
      return {
        ...base,
        code: 'context_length',
        title: CONTEXT_LENGTH_TITLE,
        message: safeMessage(
          error.message,
          'This conversation exceeded the model context window. Start a new chat or pick a model with a larger window.',
        ),
        retryable: false,
      }
    default:
      break
  }

  // The request was accepted, then the connection broke while the reply was
  // being read. The SDK marks only network failures as retryable here.
  if (
    error.statusCode !== undefined &&
    error.statusCode < 400 &&
    error.isRetryable
  ) {
    return connectionFailed(ctx, brokenConnectionDetails(error))
  }

  if (error.statusCode !== undefined && error.statusCode >= 500) {
    // Local model servers answer a chat that is too long with a plain 500.
    if (TOO_LONG_TEXT.test(errorMatchText(error))) {
      return tooLong(errorMatchText(error), ctx, base)
    }
    return {
      ...base,
      code: 'provider_unavailable',
      title: 'Provider unavailable',
      message: safeMessage(
        error.message,
        'The model provider returned a server error. This is usually temporary.',
      ),
      retryable: true,
      retryAfterSeconds: retryAfterSeconds(error),
    }
  }

  // Network failures carry no status, and some providers report a context or
  // content refusal as a plain 400: the wording and codes say what it is.
  const matched = fromMessage(
    errorMatchText(error),
    ctx,
    error.statusCode === undefined,
  )
  if (matched) {
    return {
      ...matched,
      provider: ctx.provider,
      ...(error.statusCode !== undefined && { statusCode: error.statusCode }),
      ...(base.details !== undefined && { details: base.details }),
    }
  }

  // Some providers report a rejected key as a plain 400 (Google: "API key not
  // valid"): the wording says it is an auth failure, not a bad request.
  if (rejectsApiKey(errorMatchText(error))) {
    return {
      ...base,
      code: 'auth_failed',
      title: 'Authentication failed',
      message: safeMessage(
        error.message,
        'The provider rejected your credentials. Check your API key in AI settings.',
      ),
      retryable: false,
    }
  }

  return {
    ...base,
    code: 'unknown',
    title: 'Something went wrong',
    message: safeMessage(error.message, 'The model request failed.'),
    retryable: error.isRetryable,
  }
}

function isRegionRefusal(text: string): boolean {
  return (
    /unsupported[_ ]country[_ ]region[_ ]territory/i.test(text) ||
    /country, region, or territory/i.test(text) ||
    /(?:country|region|territory)[^.\n]{0,30}not (?:supported|available)/i.test(
      text,
    ) ||
    /not (?:available|supported) in (?:your|this) (?:country|region|territory)/i.test(
      text,
    )
  )
}

/**
 * Whether a moderation check refused the content. The word alone is no proof:
 * it is also in the names of models ("omni-moderation-latest") and parameters.
 */
function isModerationRefusal(text: string): boolean {
  if (/\bmoderation_blocked\b/i.test(text)) return true
  return (
    /(?<![\w-])moderation(?![\w-])/i.test(text) &&
    /\b(?:requires|by(?: \w+){0,2}) moderation\b|\b(?:flagged|blocked|rejected|refused|violat\w+)\b/i.test(
      text,
    )
  )
}

/**
 * Only the codes for an empty account. The sentence "You exceeded your current
 * quota" is no proof: Gemini also says it for a limit that ends in seconds.
 */
function isOutOfQuota(text: string): boolean {
  return (
    /\binsufficient_quota\b/i.test(text) ||
    /\bbilling_hard_limit_reached\b/i.test(text)
  )
}

function rejectsApiKey(text: string): boolean {
  return (
    /\bapi[_ ]key\s+(?:is\s+)?(?:not\s+valid|invalid|expired)\b/i.test(text) ||
    /\binvalid[_ ]api[_ ]key\b/i.test(text) ||
    /\bapi[_ ]key[_ ](?:not[_ ]valid|invalid|expired)\b/i.test(text)
  )
}

/** The error message together with any provider body or code it carries. */
function errorMatchText(error: APICallError | StreamProviderError): string {
  const parts = [error.message]
  if (APICallError.isInstance(error)) {
    if (error.responseBody) parts.push(error.responseBody)
    if (error.data !== undefined) {
      try {
        parts.push(JSON.stringify(error.data))
      } catch {}
    }
  }
  return parts.join('\n')
}

const CONNECTION_FAILED_TEXT =
  /failed to fetch|fetch failed|cannot connect to api|unable to connect|is the computer able to access the url|econnrefused|econnreset|enotfound|eai_again|getaddrinfo|etimedout|epipe|socket hang up|socket connection was closed|other side closed|network error|ehostunreach|enetunreach/i

const REQUEST_OVER_LIMIT = /request too large for/i

/** How providers say that the chat is longer than the model can read. */
const TOO_LONG_TEXT = new RegExp(
  [
    'context length',
    'context_length_exceeded',
    'maximum context',
    'prompt is too long',
    // Bedrock also says "Too many tokens, please wait" for a rate limit.
    'too many tokens(?!,? (?:please wait|per ))',
    '(?:exceed|overflow)[^.\\n]{0,60}context (?:window|limit|size)',
    'context (?:window|limit|size)[^.\\n]{0,40}(?:exceed|overflow)',
    'exceeds the maximum number of tokens',
    'maximum prompt length',
    'input is too long',
    'prompt token count[^.\\n]{0,40}exceeds',
    'reduce the length of the (?:messages|prompt|input)',
    REQUEST_OVER_LIMIT.source,
  ].join('|'),
  'i',
)

function tooLong(
  text: string,
  ctx: ChatErrorContext,
  { statusCode, details }: Partial<ChatError> = {},
): ChatError {
  return {
    code: 'context_length',
    title: CONTEXT_LENGTH_TITLE,
    message:
      'This conversation exceeded the model context window. Start a new chat or pick a model with a larger window.',
    retryable: false,
    provider: ctx.provider,
    ...(statusCode !== undefined && { statusCode }),
    details: details ?? toDetails(text),
  }
}

/** Last-resort rungs for errors that carry no structured evidence at all. */
function fromMessage(
  message: string,
  ctx: ChatErrorContext,
  allowConnection = true,
): ChatError | null {
  const lower = message.toLowerCase()

  if (allowConnection && CONNECTION_FAILED_TEXT.test(lower)) {
    return connectionFailed(ctx, toDetails(message))
  }

  if (TOO_LONG_TEXT.test(message)) return tooLong(message, ctx)

  if (
    lower.includes('content filter') ||
    lower.includes('content_filter') ||
    lower.includes('content policy') ||
    isModerationRefusal(message) ||
    lower.includes('input was flagged')
  ) {
    return {
      code: 'content_filter',
      title: 'Content was rejected',
      message:
        'The provider rejected the content being sent or generated. Try rephrasing and send it again.',
      retryable: false,
      provider: ctx.provider,
      details: toDetails(message),
    }
  }

  if (
    lower.includes('requires apikey') ||
    lower.includes('requires baseurl') ||
    lower.includes('requires oauth') ||
    lower.includes('not authenticated with') ||
    lower.includes('is required for')
  ) {
    return {
      code: 'provider_config',
      title: 'Provider not configured',
      message: safeMessage(
        message.slice(0, DETAILS_MAX_LENGTH),
        'This provider is not fully configured.',
      ),
      retryable: false,
      provider: ctx.provider,
      details: toDetails(message),
    }
  }

  return null
}

/** Maps any thrown value onto the envelope the client renders. */
export function toChatError(
  error: unknown,
  ctx: ChatErrorContext = {},
): ChatError {
  // The SDK wraps exhausted retries; the last failure is the informative one.
  if (RetryError.isInstance(error)) {
    return toChatError(error.lastError ?? error.errors.at(-1), ctx)
  }

  if (APICallError.isInstance(error)) {
    return fromApiCallError(error, ctx)
  }

  // An error the provider reported inside a running reply. It carries the
  // status the same failure would have had as an HTTP answer.
  if (StreamProviderError.isInstance(error)) {
    const classified = fromApiCallError(error, ctx)
    if (classified.code !== 'unknown') return classified
  }

  if (LoadAPIKeyError.isInstance(error) || NoSuchModelError.isInstance(error)) {
    return {
      code: 'provider_config',
      title: 'Provider not configured',
      message: safeMessage(
        error.message,
        'This provider is not fully configured.',
      ),
      retryable: false,
      provider: ctx.provider,
      details: toDetails(error.message),
    }
  }

  if (InvalidPromptError.isInstance(error)) {
    return {
      code: 'context_length',
      title: 'Message could not be sent',
      message: safeMessage(error.message, 'This message could not be sent.'),
      retryable: false,
      provider: ctx.provider,
      details: toDetails(error.message),
    }
  }

  const message = errorText(error)
  const matched = fromMessage(message, ctx)
  if (matched) return matched

  return {
    code: 'unknown',
    title: 'Something went wrong',
    message: safeMessage(message, 'An unexpected error occurred.'),
    retryable: true,
    provider: ctx.provider,
    // The raw error is the only evidence for an error the AI SDK could not
    // classify; carry it scrubbed so the card can show it when it adds detail.
    details: toDetails(message),
  }
}

/** Serialized form for the `errorText` field of a UI message stream chunk. */
export function toChatErrorText(
  error: unknown,
  ctx: ChatErrorContext = {},
): string {
  return serializeChatError(toChatError(error, ctx))
}

/**
 * The `errorText` for any error the UI message stream reports. A failed tool
 * keeps its plain message; only a failure of the turn itself becomes the
 * classified envelope.
 */
export function streamErrorText(
  error: unknown,
  ctx: ChatErrorContext = {},
): string {
  if (isToolError(error)) return toolErrorText(error)
  return toChatErrorText(error, ctx)
}

/**
 * Safe log fields for an error that reached the stream. Tool input and tool
 * errors can carry what the user typed, so only their kind and tool name are
 * kept; provider errors keep their own message.
 */
export function streamErrorLog(
  error: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): Record<string, unknown> {
  const errorName = error instanceof Error ? error.name : typeof error
  if (
    APICallError.isInstance(error) ||
    StreamProviderError.isInstance(error) ||
    RetryError.isInstance(error)
  ) {
    return { errorName, message: redactSecrets(error.message, secrets) }
  }
  const markedTool =
    error !== null && typeof error === 'object'
      ? toolNameOfError(error)
      : undefined
  const toolName =
    markedTool ??
    (error !== null &&
    typeof error === 'object' &&
    'toolName' in error &&
    typeof error.toolName === 'string'
      ? error.toolName
      : undefined)
  return {
    errorName,
    ...(isToolError(error) && { toolError: true }),
    ...(toolName !== undefined && { toolName }),
  }
}
