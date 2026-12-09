/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * HOTP (RFC 4226) and TOTP (RFC 6238) codes, plus parsing of the keys sites
 * hand out: a Base32 string or an otpauth://totp/ URI from the QR code.
 */

import { createHmac } from 'node:crypto'

export type OtpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512'

export interface OtpParams {
  digits: number
  period: number
  algorithm: OtpAlgorithm
}

export interface ParsedOtpKey extends OtpParams {
  /** Base32, normalized (upper case, no spaces or padding). */
  secret: string
  issuer?: string
  account?: string
}

export const DEFAULT_OTP: OtpParams = {
  digits: 6,
  period: 30,
  algorithm: 'SHA1',
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
/** Shortest key worth accepting (80 bits, RFC 4226 says 128 recommended). */
const MIN_KEY_BYTES = 10
const MAX_KEY_BYTES = 128

export function normalizeBase32(input: string): string {
  return input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()
}

export function base32Decode(input: string): Buffer {
  const clean = normalizeBase32(input)
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of clean) {
    const index = BASE32.indexOf(char)
    if (index < 0) throw new Error('The key is not valid Base32.')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function base32Encode(data: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of data) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function hotp(
  key: Buffer,
  counter: number,
  params: Pick<OtpParams, 'digits' | 'algorithm'> = DEFAULT_OTP,
): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(Math.floor(counter)))
  const mac = createHmac(params.algorithm.toLowerCase(), key)
    .update(message)
    .digest()
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f
  const binary = mac.readUInt32BE(offset) & 0x7fffffff
  return String(binary % 10 ** params.digits).padStart(params.digits, '0')
}

/** The TOTP code at `timeMs` (Unix epoch milliseconds). */
export function totp(
  key: Buffer,
  timeMs: number,
  params: OtpParams = DEFAULT_OTP,
): string {
  return hotp(key, Math.floor(timeMs / 1000 / params.period), params)
}

/** Seconds until the code at `timeMs` changes. */
export function secondsRemaining(timeMs: number, period: number): number {
  return period - (Math.floor(timeMs / 1000) % period)
}

function checkParams(params: OtpParams): OtpParams {
  if (![6, 7, 8].includes(params.digits)) {
    throw new Error('Codes must have 6, 7 or 8 digits.')
  }
  if (
    !Number.isInteger(params.period) ||
    params.period < 15 ||
    params.period > 300
  ) {
    throw new Error('The code period must be 15-300 seconds.')
  }
  if (!['SHA1', 'SHA256', 'SHA512'].includes(params.algorithm)) {
    throw new Error('Unsupported algorithm.')
  }
  return params
}

function checkSecret(secret: string): string {
  const normalized = normalizeBase32(secret)
  const bytes = base32Decode(normalized).length
  if (bytes < MIN_KEY_BYTES || bytes > MAX_KEY_BYTES) {
    throw new Error('That does not look like a two-factor setup key.')
  }
  return normalized
}

/**
 * Reads a setup key: a Base32 secret (spaces allowed) or an otpauth://totp/
 * URI. HOTP (counter) URIs are refused; sites use time-based codes.
 */
export function parseOtpKey(input: string): ParsedOtpKey {
  const trimmed = input.trim()
  if (!/^otpauth:/i.test(trimmed)) {
    return { ...DEFAULT_OTP, secret: checkSecret(trimmed) }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('The otpauth link is malformed.')
  }
  if (url.hostname.toLowerCase() !== 'totp') {
    throw new Error('Only time-based (TOTP) keys are supported.')
  }
  const secret = url.searchParams.get('secret')
  if (!secret) throw new Error('The otpauth link has no secret.')
  const label = decodeURIComponent(url.pathname.replace(/^\//, ''))
  const [labelIssuer, account] = label.includes(':')
    ? label.split(/:(.*)/s, 2).map((part) => part.trim())
    : [undefined, label.trim()]
  const issuer = url.searchParams.get('issuer') ?? labelIssuer
  const params = checkParams({
    digits: Number(url.searchParams.get('digits') ?? DEFAULT_OTP.digits),
    period: Number(url.searchParams.get('period') ?? DEFAULT_OTP.period),
    algorithm: (
      url.searchParams.get('algorithm') ?? 'SHA1'
    ).toUpperCase() as OtpAlgorithm,
  })
  return {
    ...params,
    secret: checkSecret(secret),
    ...(issuer && { issuer }),
    ...(account && { account }),
  }
}
