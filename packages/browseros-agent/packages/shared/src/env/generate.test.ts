import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { generateEnvExample } from './generate'
import { ENV_REGISTRY } from './registry'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('ENV_REGISTRY', () => {
  test('contains the root env consolidation key census in order', () => {
    expect(ENV_REGISTRY.map((spec) => spec.key)).toEqual([
      'CDP_PROTOCOL_JSON',
      'BROWSEROS_BINARY',
      'BROWSEROS_CDP_PORT',
      'BROWSEROS_SERVER_PORT',
      'BROWSEROS_EXTENSION_PORT',
      'VITE_ALPHA_FEATURES',
      'BROWSEROS_USER_DATA_DIR',
      'BROWSEROS_TRUSTED_ORIGINS',
      'NODE_ENV',
      'LOG_LEVEL',
      'BROWSEROS_AI_SDK_DEVTOOLS',
      'BROWSEROS_TEST_HEADLESS',
      'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_BUCKET',
      'ESIGNER_USERNAME',
      'ESIGNER_PASSWORD',
      'ESIGNER_TOTP_SECRET',
      'ESIGNER_CREDENTIAL_ID',
    ])
    expect(ENV_REGISTRY.map((spec) => spec.key)).not.toContain(
      'R2_UPLOAD_PREFIX',
    )
    expect(ENV_REGISTRY.map((spec) => spec.key)).not.toContain(
      'R2_DOWNLOAD_PREFIX',
    )
  })

  test('carries no analytics or crash-reporting keys', () => {
    for (const spec of ENV_REGISTRY) {
      expect(spec.key).not.toMatch(/POSTHOG|SENTRY|CLAW/)
    }
  })

  test('registers the eSigner inputs', () => {
    const specs = Object.fromEntries(
      ENV_REGISTRY.map((spec) => [spec.key, spec]),
    )

    expect(specs.ESIGNER_USERNAME).toMatchObject({
      section: 'sign',
      secret: false,
      modes: { production: { value: '' } },
    })
    expect(specs.ESIGNER_PASSWORD).toMatchObject({
      section: 'sign',
      secret: true,
      modes: { production: { value: '' } },
    })
    expect(specs.ESIGNER_TOTP_SECRET).toMatchObject({
      section: 'sign',
      secret: true,
      modes: { production: { value: '' } },
    })
    expect(specs.ESIGNER_CREDENTIAL_ID).toMatchObject({
      section: 'sign',
      secret: false,
      modes: { production: { value: '' } },
    })
  })
})

describe('generateEnvExample', () => {
  test('is deterministic', () => {
    expect(generateEnvExample('development')).toBe(
      generateEnvExample('development'),
    )
    expect(generateEnvExample('production')).toBe(
      generateEnvExample('production'),
    )
  })

  test('renders eSigner inputs for production only', () => {
    const development = generateEnvExample('development')
    const production = generateEnvExample('production')

    expect(development).not.toContain('ESIGNER_')
    expect(production).toContain('\n# --- sign ---\n')
    expect(production).toContain('\nESIGNER_USERNAME=\n')
    expect(production).toContain('\nESIGNER_PASSWORD=\n')
    expect(production).toContain('\nESIGNER_TOTP_SECRET=\n')
    expect(production).toContain('\nESIGNER_CREDENTIAL_ID=\n')
    expect(production.indexOf('# --- sign ---')).toBeGreaterThan(
      production.indexOf('# --- upload ---'),
    )
  })

  test.each([
    ['development', '.env.development.example'],
    ['production', '.env.production.example'],
  ] as const)('matches committed %s example', (mode, file) => {
    expect(generateEnvExample(mode)).toBe(
      readFileSync(join(ROOT_DIR, file), 'utf8'),
    )
  })
})
