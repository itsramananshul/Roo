import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildTelegramMessages,
  createRateLimiter,
  TELEGRAM_MESSAGE_LIMIT,
  validateSubmission,
} from '../api/_feedback-core.mjs'

const good = {
  answers: [
    { question: 'What did you use Roo for last?', answer: 'Booking a hotel in Lisbon' },
    { question: 'What got in the way?', answer: '' },
  ],
  appVersion: '0.0.187',
  platform: 'macOS',
}

test('accepts a normal submission and trims it', () => {
  const r = validateSubmission({ ...good, answers: [{ question: ' Q ', answer: ' A ' }] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.value.answers, [{ question: 'Q', answer: 'A' }])
})

test('refuses empty, oversized and malformed submissions', () => {
  assert.equal(validateSubmission(null).ok, false)
  assert.equal(validateSubmission({ answers: [] }).ok, false)
  assert.equal(validateSubmission({ answers: [{ question: 'Q', answer: '  ' }] }).ok, false)
  assert.equal(validateSubmission({ answers: [{ question: 'Q', answer: 'x'.repeat(4001) }] }).ok, false)
  assert.equal(validateSubmission({ answers: Array(13).fill({ question: 'Q', answer: 'A' }) }).ok, false)
  assert.equal(validateSubmission({ ...good, platform: 'x'.repeat(81) }).ok, false)
  assert.equal(validateSubmission({ answers: [{ question: 1, answer: 'A' }] }).ok, false)
})

test('a short response is one message with every question and answer', () => {
  const [message, ...rest] = buildTelegramMessages(validateSubmission(good).value)
  assert.equal(rest.length, 0)
  assert.match(message, /Roo 0\.0\.187 · macOS/)
  assert.match(message, /What did you use Roo for last\?\nBooking a hotel in Lisbon/)
  assert.match(message, /What got in the way\?\n\(no answer\)/)
})

test('a long response is split into messages under the Telegram limit', () => {
  const answers = Array.from({ length: 10 }, (_, i) => ({ question: `Q${i}`, answer: '¤'.repeat(3_999) }))
  const messages = buildTelegramMessages(validateSubmission({ answers, summary: '§'.repeat(5_000) }).value)
  assert.ok(messages.length > 10)
  for (const m of messages) assert.ok(m.length <= TELEGRAM_MESSAGE_LIMIT)
  const total = messages.join('').replace(/[^¤§]/g, '').length
  assert.equal(total, 10 * 3_999 + 5_000)
})

test('rate limiter allows the limit and then refuses until the window passes', () => {
  const allow = createRateLimiter({ limit: 2, windowMs: 1000 })
  assert.equal(allow('ip', 0), true)
  assert.equal(allow('ip', 10), true)
  assert.equal(allow('ip', 20), false)
  assert.equal(allow('ip', 1500), true)
})
