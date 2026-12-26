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
let systemIsDark = false

beforeEach(() => {
  const { window, document } = parseHTML('<html><head></head></html>')
  Object.assign(window, { matchMedia: () => ({ matches: systemIsDark }) })
  scope.window = window
  scope.document = document
  scope.localStorage = { getItem: () => remembered }
  scope.chrome = { storage: { local: { get: async () => saved } } }
  scope.defineUnlistedScript = (main: () => void) => main
  remembered = null
  saved = {}
  systemIsDark = false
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

  it('looks up System at that moment', async () => {
    remembered = '{"theme":"system","darkLook":"glow","lightLook":"glow"}'
    systemIsDark = true
    await boot()
    expect(pageClasses()).toContain('dark')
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
