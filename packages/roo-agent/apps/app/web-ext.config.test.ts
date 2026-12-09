import { describe, expect, it } from 'bun:test'

describe('web-ext Chromium product args', () => {
  it('launches the browser as the main product', async () => {
    const module = await import('./web-ext.config.ts')
    const config = module.default as { chromiumArgs: string[] }

    expect(config.chromiumArgs).toContain('--browseros-product=browseros')
  })
})
