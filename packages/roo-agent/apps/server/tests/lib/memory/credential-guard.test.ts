import { describe, expect, test } from 'bun:test'
import {
  assertNoSecrets,
  detectSecret,
  redactSecrets,
  SecretContentError,
} from '../../../src/lib/memory/credential-guard'

// Synthetic, non-functional values shaped like real secrets.
const SECRETS: Array<[string, string]> = [
  ['my password is hunter2!', 'password'],
  ['my password is monkey', 'password'],
  ['password: correcthorsebattery', 'password'],
  ['The wifi passphrase was Summer2024', 'password'],
  ['api_key=abcd1234efgh5678', 'password'],
  ['use token: 9f8e7d6c5b4a', 'password'],
  ['Anthropic key sk-ant-REDACTEDREDACTEDREDACTED01', 'api_key'],
  ['stripe sk_test_FAKEFAKEFAKEFAKE0000', 'api_key'],
  ['AWS AKIAIOSFODNN7EXAMPLE', 'api_key'],
  ['ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0000', 'api_key'],
  ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'api_key'],
  [
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'api_key',
  ],
  [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    'private_key',
  ],
  ['card 4111 1111 1111 1111 exp 12/29', 'card_number'],
  ['4242424242424242', 'card_number'],
  ['Your verification code is 482913', 'otp_code'],
  ['OTP: 123456', 'otp_code'],
  ['2FA code 654321', 'otp_code'],
  ['SSN 123-45-6789', 'ssn'],
  ['social security number 123456789', 'ssn'],
  ['my PIN is 4821', 'password'],
  ['My password is: hunter2zz', 'password'],
  ['My password for Netflix is hunter2zz', 'password'],
  ['The API key is: abcd1234efgh', 'password'],
  ['My PIN is: 4821', 'password'],
  ['my password was changed to hunter2zz', 'password'],
]

const SAFE = [
  'Prefers short answers without preamble',
  'My password manager is 1Password',
  'The password is stored in the team vault',
  'Working on the Q3 pricing page with Maya',
  'Lives in Pune; office zip code 411001',
  'Call me at 9am on Thursdays',
  'Order #12345678 shipped',
  'On github.com, open the Files tab first',
  'Uses a token-based auth flow at work',
  'Maya Chen is the design lead',
  'Prefers 2FA via authenticator apps',
  'My password for work is stored in the team vault',
  'My password for the bank is complicated',
  'The guest wifi password is taped to the fridge',
  'My wifi password is under the router',
  'The API key is rotated every month',
  'My password is different for every site',
  'The staging password is with Maya',
]

describe('credential guard', () => {
  test.each(SECRETS)('detects %p', (text, kind) => {
    expect(detectSecret(text)).toBe(kind as never)
  })

  test.each(SAFE)('lets %p through', (text) => {
    expect(detectSecret(text)).toBeNull()
  })

  test('a redacted placeholder is not itself a secret', () => {
    expect(detectSecret('https://x.com/r?token=[redacted]&id=1')).toBeNull()
    expect(detectSecret('Use api key: [redacted] to sign in')).toBeNull()
    expect(detectSecret('Sign in, my password is [redacted]')).toBeNull()
    expect(redactSecrets('https://x.com/r?token=[redacted]&id=1')).toBe(
      'https://x.com/r?token=[redacted]&id=1',
    )
    expect(detectSecret('password: [redacted]hunter2')).toBe('password')
    expect(redactSecrets('password: [redacted]hunter2')).toBe(
      'password: [redacted]',
    )
    expect(detectSecret('token=[redacted]abc123')).toBe('password')
  })

  test('a number that fails the Luhn check is not a card', () => {
    expect(detectSecret('tracking 4111111111111112')).toBeNull()
  })

  test('redaction keeps labels and removes values', () => {
    expect(redactSecrets('password: hunter2 and code 1')).toBe(
      'password: [redacted] and code 1',
    )
    expect(redactSecrets('verification code is 482913')).toBe(
      'verification code is [redacted]',
    )
    expect(redactSecrets('pay with 4111 1111 1111 1111')).toBe(
      'pay with [redacted]',
    )
    expect(redactSecrets('Prefers short answers')).toBe('Prefers short answers')
    expect(redactSecrets('My password is: hunter2zz')).toBe(
      'My password is: [redacted]',
    )
    expect(redactSecrets('My password for Netflix is hunter2zz')).toBe(
      'My password for Netflix is [redacted]',
    )
  })

  test('assertNoSecrets throws a typed error', () => {
    expect(() => assertNoSecrets('fine', 'OTP 123456')).toThrow(
      SecretContentError,
    )
    expect(() => assertNoSecrets('fine', undefined, null)).not.toThrow()
  })
})
