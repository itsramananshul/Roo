// The survey feedback endpoint's logic, kept free of the Vercel request object
// so it can be tested with plain values.
// Payload bounds: a survey is a handful of short answers.
export const MAX_BODY_BYTES = 32_000
export const MAX_ANSWERS = 12
export const MAX_QUESTION_CHARS = 300
export const MAX_ANSWER_CHARS = 4_000
export const MAX_SUMMARY_CHARS = 6_000
export const MAX_META_CHARS = 80

/** Roo's built-in assistant, whose survey page sends the feedback. */
export const ROO_EXTENSION_ORIGIN = 'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica'

const isString = (v) => typeof v === 'string'

/** Checks a submission and returns it trimmed, or the reason it was refused. */
export function validateSubmission(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Expected a JSON object' }
  const { answers, summary, appVersion, platform, model } = input
  if (!Array.isArray(answers) || answers.length === 0 || answers.length > MAX_ANSWERS) {
    return { ok: false, error: `answers must have 1 to ${MAX_ANSWERS} items` }
  }
  const clean = []
  for (const a of answers) {
    if (!a || !isString(a.question) || !isString(a.answer)) {
      return { ok: false, error: 'Each answer needs a question and an answer' }
    }
    if (a.question.length > MAX_QUESTION_CHARS || a.answer.length > MAX_ANSWER_CHARS) {
      return { ok: false, error: 'An answer is too long' }
    }
    clean.push({ question: a.question.trim(), answer: a.answer.trim() })
  }
  if (!clean.some((a) => a.answer.length > 0)) return { ok: false, error: 'All answers are empty' }
  if (summary !== undefined && summary !== null && (!isString(summary) || summary.length > MAX_SUMMARY_CHARS)) {
    return { ok: false, error: 'summary must be a short string' }
  }
  for (const [name, value] of Object.entries({ appVersion, platform, model })) {
    if (value !== undefined && value !== null && (!isString(value) || value.length > MAX_META_CHARS)) {
      return { ok: false, error: `${name} must be a short string` }
    }
  }
  return {
    ok: true,
    value: {
      answers: clean,
      summary: summary ? summary.trim() : '',
      appVersion: appVersion ?? '',
      platform: platform ?? '',
      model: model ?? '',
    },
  }
}

/** Telegram's limit is 4096 characters a message; stay safely under it. */
export const TELEGRAM_MESSAGE_LIMIT = 3_900

/**
 * The response as plain-text Telegram messages (no Markdown, so nothing in an
 * answer can change the formatting), split where needed to fit the limit.
 */
export function buildTelegramMessages(submission) {
  const meta = [submission.appVersion && `Roo ${submission.appVersion}`, submission.platform]
    .filter(Boolean)
    .join(' · ')
  const blocks = [`🐼 New Roo survey response${meta ? `\n${meta}` : ''}`]
  for (const a of submission.answers) blocks.push(`❓ ${a.question}\n${a.answer || '(no answer)'}`)
  if (submission.summary) {
    blocks.push(`📝 Summary${submission.model ? ` (${submission.model})` : ''}\n${submission.summary}`)
  }
  const messages = []
  let current = ''
  const push = (text) => {
    if (current && current.length + 2 + text.length > TELEGRAM_MESSAGE_LIMIT) {
      messages.push(current)
      current = ''
    }
    current = current ? `${current}\n\n${text}` : text
  }
  for (const block of blocks) {
    if (block.length <= TELEGRAM_MESSAGE_LIMIT) push(block)
    else for (let i = 0; i < block.length; i += TELEGRAM_MESSAGE_LIMIT) push(block.slice(i, i + TELEGRAM_MESSAGE_LIMIT))
  }
  if (current) messages.push(current)
  return messages
}

/** A small per-instance limiter; it slows a flood, it is not a hard quota. */
export function createRateLimiter({ limit, windowMs }) {
  const hits = new Map()
  return (key, now = Date.now()) => {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs)
    if (recent.length >= limit) {
      hits.set(key, recent)
      return false
    }
    recent.push(now)
    hits.set(key, recent)
    if (hits.size > 5_000) hits.clear()
    return true
  }
}
