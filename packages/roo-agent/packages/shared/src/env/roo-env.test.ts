import { describe, expect, it } from 'bun:test'
import { legacyEnvKey, readEnv, withLegacyEnvAliases } from './roo-env'

describe('legacyEnvKey', () => {
  it('maps ROO_ names to their BROWSEROS_ names', () => {
    expect(legacyEnvKey('ROO_DIR')).toBe('BROWSEROS_DIR')
    expect(legacyEnvKey('ROO_TRUSTED_ORIGINS')).toBe(
      'BROWSEROS_TRUSTED_ORIGINS',
    )
    expect(legacyEnvKey('NODE_ENV')).toBeUndefined()
  })
})

describe('readEnv', () => {
  it('reads the new name first', () => {
    expect(readEnv('ROO_DIR', { ROO_DIR: 'new', BROWSEROS_DIR: 'old' })).toBe(
      'new',
    )
  })

  it('falls back to the old name', () => {
    expect(readEnv('ROO_DIR', { BROWSEROS_DIR: 'old' })).toBe('old')
  })

  it('treats an empty new value as set', () => {
    expect(readEnv('ROO_DIR', { ROO_DIR: '', BROWSEROS_DIR: 'old' })).toBe('')
  })

  it('returns undefined when neither is set', () => {
    expect(readEnv('ROO_DIR', {})).toBeUndefined()
    expect(readEnv('NODE_ENV', { BROWSEROS_NODE_ENV: 'x' })).toBeUndefined()
  })
})

describe('withLegacyEnvAliases', () => {
  it('adds ROO_ names for BROWSEROS_ values without overriding', () => {
    const input = {
      BROWSEROS_CDP_PORT: '9005',
      BROWSEROS_SERVER_PORT: '9105',
      ROO_SERVER_PORT: '9200',
      OTHER: 'x',
    }
    expect(withLegacyEnvAliases(input)).toEqual({
      ...input,
      ROO_CDP_PORT: '9005',
    })
    expect(input).not.toHaveProperty('ROO_CDP_PORT')
  })
})
