import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'

const scope = globalThis as unknown as Record<string, unknown>
const replaced = [
  'defineUnlistedScript',
  'window',
  'document',
  'localStorage',
  'chrome',
]
const before = new Map(replaced.map((name) => [name, scope[name]]))

let remembered: string | null = null
let saved: Record<string, unknown> = {}
let browserIsDark = false
let computerIsDark: string | null = null

beforeEach(() => {
  const { window, document } = parseHTML('<html><head></head></html>')
  Object.assign(window, { matchMedia: () => ({ matches: browserIsDark }) })
  scope.window = window
  scope.document = document
  scope.localStorage = {
    getItem: (key: string) =>
      key === 'roo-computer-is-dark' ? computerIsDark : remembered,
  }
  scope.chrome = { storage: { local: { get: async () => saved } } }
  scope.defineUnlistedScript = (main: () => void) => main
  remembered = null
  saved = {}
  browserIsDark = false
  computerIsDark = null
})

// Other test files may share this process: leave no page globals behind.
afterAll(() => {
  for (const [name, value] of before) {
    if (value === undefined) delete scope[name]
    else scope[name] = value
  }
})

async function boot() {
  const script = (await import('@/entrypoints/theme-boot')).default
  ;(script as unknown as () => void)()
}
const pageClasses = () => [...document.documentElement.classList].sort()

describe('theme-boot', () => {
  it('shows the remembered mode and look without waiting', async () => {
    remembered = '{"theme":"dark","darkLook":"black","lightLook":"white"}'
    await boot()
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-white'])
  })

  it('shows System as the computer, not the browser', async () => {
    remembered = '{"theme":"system","darkLook":"glow","lightLook":"glow"}'
    computerIsDark = 'true'
    await boot()
    expect(pageClasses()).toContain('dark')
  })

  it('tells the browser the mode, so it draws matching scrollbars', async () => {
    remembered = '{"theme":"dark","darkLook":"glow","lightLook":"glow"}'
    await boot()
    expect(document.documentElement.style.colorScheme).toBe('dark')
    // Light in Roo stays light in a browser whose own Mode is Dark.
    browserIsDark = true
    remembered = '{"theme":"light","darkLook":"glow","lightLook":"glow"}'
    await boot()
    expect(document.documentElement.style.colorScheme).toBe('light')
  })

  it('reads the saved choice on the first page after an update', async () => {
    saved = { theme: 'dark', darkLook: 'neutral' }
    await boot()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pageClasses()).toEqual([
      'dark',
      'roo-dark-neutral',
      'roo-light-glow',
    ])
  })

  it('survives a damaged copy', async () => {
    remembered = '{not json'
    saved = { theme: 'purple' }
    await boot()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pageClasses()).toEqual(['light', 'roo-dark-glow', 'roo-light-glow'])
  })
})
