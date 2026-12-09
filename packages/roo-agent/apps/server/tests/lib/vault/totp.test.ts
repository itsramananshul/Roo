import { describe, expect, it } from 'bun:test'
import {
  base32Decode,
  base32Encode,
  hotp,
  parseOtpKey,
  secondsRemaining,
  totp,
} from '../../../src/lib/vault/totp'

// RFC 6238 Appendix B seeds: ASCII "1234567890" repeated to the hash size.
const SEED_SHA1 = Buffer.from('12345678901234567890')
const SEED_SHA256 = Buffer.from('12345678901234567890123456789012')
const SEED_SHA512 = Buffer.from(
  '1234567890123456789012345678901234567890123456789012345678901234',
)

describe('TOTP (RFC 6238 test vectors)', () => {
  const vectors: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ]
  for (const [seconds, sha1, sha256, sha512] of vectors) {
    it(`matches at T=${seconds}`, () => {
      const at = seconds * 1000
      const base = { digits: 8, period: 30 }
      expect(totp(SEED_SHA1, at, { ...base, algorithm: 'SHA1' })).toBe(sha1)
      expect(totp(SEED_SHA256, at, { ...base, algorithm: 'SHA256' })).toBe(
        sha256,
      )
      expect(totp(SEED_SHA512, at, { ...base, algorithm: 'SHA512' })).toBe(
        sha512,
      )
    })
  }
})

describe('HOTP (RFC 4226 Appendix D)', () => {
  it('matches the published values', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ]
    expected.forEach((code, counter) => {
      expect(hotp(SEED_SHA1, counter)).toBe(code)
    })
  })
})

describe('keys', () => {
  it('round-trips Base32 and tolerates spaces and case', () => {
    const encoded = base32Encode(SEED_SHA1)
    expect(encoded).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq')).toEqual(
      SEED_SHA1,
    )
  })

  it('parses otpauth URIs', () => {
    const parsed = parseOtpKey(
      'otpauth://totp/Example:alice@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Example&digits=8&period=60&algorithm=SHA256',
    )
    expect(parsed).toEqual({
      secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      digits: 8,
      period: 60,
      algorithm: 'SHA256',
      issuer: 'Example',
      account: 'alice@example.com',
    })
  })

  it('refuses HOTP links, bad Base32 and too-short keys', () => {
    expect(() =>
      parseOtpKey('otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ'),
    ).toThrow('time-based')
    expect(() => parseOtpKey('not-base32!')).toThrow()
    expect(() => parseOtpKey('GEZDGNBV')).toThrow('setup key')
  })

  it('counts down to the next code', () => {
    expect(secondsRemaining(59_000, 30)).toBe(1)
    expect(secondsRemaining(60_000, 30)).toBe(30)
  })
})
