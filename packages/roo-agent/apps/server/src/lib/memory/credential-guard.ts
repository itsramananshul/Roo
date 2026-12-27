/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Keeps credentials out of everything the assistant stores for later.
 *
 * Memory notes and playbooks are replayed into future prompts and shown in
 * the settings pages, so a password or API key that slipped into one would be
 * repeated to every later model call. This guard is the single definition of
 * "looks like a secret": memory (auto-extracted and explicit notes, the HTTP
 * routes) refuses such text, and the playbook recorder redacts it.
 *
 * The rules prefer precision over recall. Each one needs either a well-known
 * key format or an explicit label ("password: …", "verification code 123456"),
 * because a guard that rejects ordinary notes ("my password manager is
 * 1Password") would make memory useless and teach users to work around it.
 */

export type SecretKind =
  | 'private_key'
  | 'api_key'
  | 'password'
  | 'card_number'
  | 'otp_code'
  | 'ssn'

interface SecretRule {
  kind: SecretKind
  /** Global regex. With `keepGroup`, group 1 is a label kept on redaction. */
  pattern: RegExp
  keepGroup?: boolean
  /** Extra check on the full match; false means "not actually a secret". */
  validate?: (match: string, value: string) => boolean
}

export const REDACTED = '[redacted]'

/**
 * A value that is a redaction placeholder, possibly followed by a separator
 * or rest of the line ("token=[redacted]&id=1", "password is [redacted].").
 * Anything that continues with credential characters is not trusted.
 */
function isRedactedPlaceholder(value: string): boolean {
  if (!value.startsWith(REDACTED)) return false
  const rest = value.slice(REDACTED.length)
  return rest === '' || !/^[A-Za-z0-9_+/=-]/.test(rest)
}

/** Lowercase words that follow "password is" without being a password. */
const BENIGN_PASSWORD_WORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'your',
  'our',
  'their',
  'same',
  'stored',
  'saved',
  'kept',
  'managed',
  'required',
  'optional',
  'needed',
  'not',
  'never',
  'in',
  'on',
  'set',
  'reset',
  'changed',
  'expired',
  'wrong',
  'incorrect',
  'correct',
  'invalid',
  'missing',
  'empty',
  'hidden',
  'shared',
  'secure',
  'strong',
  'weak',
  'long',
  'short',
  'too',
  'also',
  'only',
  'always',
  'usually',
  'generated',
  'protected',
  'encrypted',
  'handled',
  'synced',
  'remembered',
  'filled',
  'entered',
  'typed',
  'something',
  'new',
  'different',
  'another',
  'complicated',
  'complex',
  'simple',
  'easy',
  'hard',
  'random',
  'unique',
  'personal',
  'private',
  'important',
  'with',
  'under',
  'over',
  'near',
  'behind',
  'inside',
  'beside',
  'above',
  'below',
  'around',
  'taped',
  'posted',
  'printed',
  'written',
  'pasted',
  'rotated',
  'updated',
  'renewed',
])

function luhnValid(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

const SECRET_RULES: SecretRule[] = [
  {
    kind: 'private_key',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  {
    kind: 'api_key',
    pattern: new RegExp(
      [
        // OpenAI / Anthropic style
        String.raw`\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{16,}`,
        // Stripe
        String.raw`\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`,
        // AWS access key ids
        String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
        // GitHub tokens
        String.raw`\bgh[pousr]_[A-Za-z0-9]{30,}`,
        String.raw`\bgithub_pat_[A-Za-z0-9_]{30,}`,
        // GitLab, npm, Slack, Google
        String.raw`\bglpat-[A-Za-z0-9_-]{20,}`,
        String.raw`\bnpm_[A-Za-z0-9]{30,}`,
        String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`,
        String.raw`\bAIza[0-9A-Za-z_-]{35}`,
        // JSON Web Tokens
        String.raw`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
      ].join('|'),
      'g',
    ),
  },
  {
    // "Authorization: Bearer abc…" and "bearer token abc…".
    kind: 'api_key',
    pattern: /(\bbearer\s+(?:token\s+)?)([A-Za-z0-9._~+/=-]{20,})/gi,
    keepGroup: true,
  },
  {
    // Labelled with a separator: "api key: abc", "token=abc", "password is: x".
    kind: 'password',
    pattern:
      /(\b(?:password|passwd|pwd|passcode|passphrase|secret|client[ _-]?secret|api[ _-]?key|access[ _-]?key|secret[ _-]?key|private[ _-]?key|auth[ _-]?token|access[ _-]?token|refresh[ _-]?token|session[ _-]?token|token)\s*(?:(?:is|was)\s*[:=]\s*|[:=]\s*)["'`]?)([^\s"'`,;]{4,})/gi,
    keepGroup: true,
  },
  {
    // Labelled in prose: "my password is hunter2", "the api key was abc123",
    // "my password for Netflix is hunter2", "my password was changed to x".
    kind: 'password',
    pattern:
      /(\b(?:password|passwd|passcode|passphrase|api[ _-]?key|access[ _-]?key|secret[ _-]?key|auth[ _-]?token|access[ _-]?token|client[ _-]?secret)(?:\s+(?:for|of)\s+[^,.;:!?\n]{1,40})?(?:\s+(?:(?:was|were|is|has been|have been|got)\s+)?(?:changed|updated|reset|set|switched)\s+to\s+|\s+(?:is|was|would be|will be)(?:\s*[:=]\s*|\s+))["'`]?)([^\s"'`,;]{4,})/gi,
    keepGroup: true,
    validate: (_match, value) => {
      const word = value.replace(/[.!?]+$/, '')
      return !(/^[a-z]+$/.test(word) && BENIGN_PASSWORD_WORDS.has(word))
    },
  },
  {
    kind: 'password',
    pattern:
      /(\bpin(?:\s+(?:code|number))?\s*(?:(?:is|was)\s*[:=]?|[:=])\s*)(\d{4,8})\b/gi,
    keepGroup: true,
  },
  {
    kind: 'otp_code',
    pattern:
      /(\b(?:otp|totp|one[- ]time\s+(?:pass(?:word|code)?|code|pin)|verification\s+code|security\s+code|confirmation\s+code|2fa(?:\s+code)?|mfa(?:\s+code)?|two[- ]factor\s+code|auth(?:entication)?\s+code|log[- ]?in\s+code|sign[- ]?in\s+code|sms\s+code)\b[^0-9\n]{0,20})(\d{4,8}|\d{3}[ -]\d{3})\b/gi,
    keepGroup: true,
  },
  {
    kind: 'ssn',
    pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
  },
  {
    kind: 'ssn',
    pattern:
      /(\b(?:ssn|social\s+security(?:\s+number)?)\b[^0-9\n]{0,15})(\d{9}|\d{3}[ -]\d{2}[ -]\d{4})\b/gi,
    keepGroup: true,
  },
  {
    kind: 'card_number',
    pattern: /\b\d(?:[ -]?\d){12,18}\b/g,
    validate: (match) => {
      const digits = match.replace(/[ -]/g, '')
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits)
    },
  },
]

/**
 * The first kind of secret found in `text`, or null when it looks safe to
 * store. Used to refuse a note outright.
 */
export function detectSecret(text: string): SecretKind | null {
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0
    for (const match of text.matchAll(rule.pattern)) {
      const value = rule.keepGroup ? (match[2] ?? match[0]) : match[0]
      // Already-redacted text stays safe through a second guard pass.
      if (isRedactedPlaceholder(value)) continue
      if (!rule.validate || rule.validate(match[0], value)) return rule.kind
    }
  }
  return null
}

/**
 * `text` with every detected secret replaced by `[redacted]`, keeping labels
 * ("password: [redacted]") so a reader still knows what was there. Used where
 * dropping the whole text would lose useful context, such as a recorded run.
 */
export function redactSecrets(text: string): string {
  let result = text
  for (const rule of SECRET_RULES) {
    result = result.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string
      const label = rule.keepGroup ? (args[1] as string) : ''
      const value = rule.keepGroup ? (args[2] as string) : match
      if (isRedactedPlaceholder(value)) return match
      if (rule.validate && !rule.validate(match, value)) return match
      return `${label}${REDACTED}`
    })
  }
  return result
}

/** Human-readable reason for an API error or a tool refusal. */
export function describeSecret(kind: SecretKind): string {
  switch (kind) {
    case 'private_key':
      return 'a private key'
    case 'api_key':
      return 'an API key or access token'
    case 'password':
      return 'a password or secret'
    case 'card_number':
      return 'a payment card number'
    case 'otp_code':
      return 'a one-time or verification code'
    case 'ssn':
      return 'a social security number'
  }
}

/** Thrown by stores asked to persist text the guard rejects. */
export class SecretContentError extends Error {
  constructor(readonly secretKind: SecretKind) {
    super(
      `Refused to store text that looks like ${describeSecret(secretKind)}. Remove the secret and try again.`,
    )
    this.name = 'SecretContentError'
  }
}

/** Throws SecretContentError when any of `texts` looks like a secret. */
export function assertNoSecrets(
  ...texts: Array<string | null | undefined>
): void {
  for (const text of texts) {
    if (!text) continue
    const kind = detectSecret(text)
    if (kind) throw new SecretContentError(kind)
  }
}
