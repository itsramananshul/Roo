import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { applyAppearance } from './appearance'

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
let read: () => Promise<Record<string, unknown>>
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
  read = async () => saved
  scope.chrome = { storage: { local: { get: () => read() } } }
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Extension storage that answers only when told to. */
function holdRead() {
  let answer = () => {}
  read = () =>
    new Promise((resolve) => {
      answer = () => resolve(saved)
    })
  return async () => {
    answer()
    await settle()
  }
}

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

  it('leaves a page alone that got its look before the late answer', async () => {
    // No copy either: it can't be written when localStorage is broken or full.
    saved = { theme: 'light' }
    const answer = holdRead()
    await boot()
    applyAppearance(
      document.documentElement,
      { theme: 'dark', darkLook: 'black', lightLook: 'glow' },
      'dark',
    )
    await answer()
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-glow'])
    expect(document.documentElement.style.colorScheme).toBe('dark')
  })

  it('prefers a choice another window made before the late answer', async () => {
    saved = { theme: 'light' }
    const answer = holdRead()
    await boot()
    remembered = '{"theme":"dark","darkLook":"black","lightLook":"glow"}'
    await answer()
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-glow'])
  })

  it('opens in the default look when nothing is saved', async () => {
    await boot()
    await settle()
    expect(pageClasses()).toEqual(['light', 'roo-dark-glow', 'roo-light-glow'])
  })

  for (const [name, fail] of [
    ['refuses', () => Promise.reject(new Error('storage is broken'))],
    [
      'throws',
      () => {
        throw new Error('storage is gone')
      },
    ],
  ] as const) {
    it(`opens in the default look, without an error, when storage ${name}`, async () => {
      const uncaught: unknown[] = []
      const note = (error: unknown) => uncaught.push(error)
      process.on('unhandledRejection', note)
      try {
        read = fail
        await boot()
        await settle()
        await settle()
      } finally {
        process.off('unhandledRejection', note)
      }
      expect(uncaught).toEqual([])
      expect(pageClasses()).toEqual([
        'light',
        'roo-dark-glow',
        'roo-light-glow',
      ])
    })
  }
})

describe('pages that run theme-boot', () => {
  for (const page of ['app', 'sidepanel', 'mic-permission']) {
    it(`${page} runs it in <head>, before the first paint`, async () => {
      const file = join(
        import.meta.dir,
        '../../entrypoints',
        page,
        'index.html',
      )
      const { document } = parseHTML(await readFile(file, 'utf8'))
      const script = document.querySelector(
        'head > script[src="/theme-boot.js"]',
      )
      expect(script).not.toBeNull()
      // Any of these would let the page paint first.
      for (const late of ['type', 'defer', 'async']) {
        expect(script?.hasAttribute(late)).toBe(false)
      }
    })
  }
})

it('the app page is as wide as its window, also beside a wide scrollbar', async () => {
  const file = join(import.meta.dir, '../../entrypoints/app/index.html')
  const { document } = parseHTML(await readFile(file, 'utf8'))
  // 100vw counts the scrollbar in, so Windows would scroll sideways too.
  expect(document.body.classList.contains('w-screen')).toBe(false)
})
