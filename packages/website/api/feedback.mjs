// POST /api/feedback: Roo's survey sends a response here once the user presses
// Send. It is forwarded to the owner as Telegram messages from their own bot.
// Nothing is stored on the website.
//
// Environment: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID.
import {
  buildTelegramMessages,
  createRateLimiter,
  MAX_BODY_BYTES,
  ROO_EXTENSION_ORIGIN,
  validateSubmission,
} from './_feedback-core.mjs'

const allowSubmit = createRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 })

function json(res, status, data) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(data))
}

function cors(req, res) {
  if (req.headers.origin === ROO_EXTENSION_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ROO_EXTENSION_ORIGIN)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Max-Age', '86400')
  }
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Too large'), { status: 413 })
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
}

async function sendTelegram(text) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: process.env.TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: true,
    }),
  })
  return response.ok
}

const clientIp = (req) =>
  String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown'

export default async function handler(req, res) {
  cors(req, res)
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    return res.end()
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS')
    return json(res, 405, { ok: false, error: 'Method not allowed' })
  }
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    return json(res, 503, { ok: false, error: 'Feedback is not set up yet' })
  }
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
    return json(res, 413, { ok: false, error: 'Too large' })
  }
  if (!allowSubmit(clientIp(req))) return json(res, 429, { ok: false, error: 'Too many responses, try later' })

  let input
  try {
    input = await readJson(req)
  } catch (error) {
    return json(res, error.status ?? 400, { ok: false, error: 'Invalid JSON' })
  }
  const checked = validateSubmission(input)
  if (!checked.ok) return json(res, 400, { ok: false, error: checked.error })

  for (const text of buildTelegramMessages(checked.value)) {
    if (!(await sendTelegram(text))) {
      console.error('Telegram refused a feedback message')
      return json(res, 502, { ok: false, error: 'Could not deliver the response' })
    }
  }
  return json(res, 200, { ok: true })
}
