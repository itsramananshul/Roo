import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('web-ext Chromium product args', () => {
  it('launches the browser as the main product', async () => {
    const module = await import('./web-ext.config.ts')
    const config = module.default as { chromiumArgs: string[] }

    // The prebuilt browser still names its switch and product "browseros".
    expect(config.chromiumArgs).toContain('--browseros-product=browseros')
  })

  it('launches a quiet test browser and blocks notifications', async () => {
    const module = await import('./web-ext.config.ts')
    const config = module.default as {
      chromiumArgs: string[]
      chromiumProfile: string
    }
    expect(config.chromiumArgs).toContain('--no-first-run')
    expect(config.chromiumArgs).toContain('--no-default-browser-check')
    expect(config.chromiumArgs).toContain('--disable-notifications')
    expect(config.chromiumArgs).toContain('--deny-permission-prompts')

    const prefs = JSON.parse(
      readFileSync(
        join(config.chromiumProfile, 'Default', 'Preferences'),
        'utf8',
      ),
    )
    expect(prefs.profile.default_content_setting_values.notifications).toBe(2)
  })
})
