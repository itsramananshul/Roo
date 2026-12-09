/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it } from 'bun:test'
import { IdentityService } from '../../src/lib/identity'

describe('IdentityService', () => {
  it('uses the install id when config provides one', () => {
    const service = new IdentityService()

    service.initialize({ installId: 'install-123' })

    expect(service.getRooId()).toBe('install-123')
  })

  it('uses an ephemeral UUID when durable installation state is unavailable', () => {
    const service = new IdentityService()

    service.initialize({ installId: '' })

    expect(service.getRooId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
  })
})
