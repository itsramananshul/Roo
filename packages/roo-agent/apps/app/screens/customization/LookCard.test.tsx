import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { parseHTML } from 'linkedom'
import type { FC } from 'react'

mock.module('@/lib/log-error', () => ({ logError: () => {} }))

/**
 * Runs the real card, provider, store and storage library against a stand-in
 * for the browser: a page, its system setting, and extension storage whose
 * writes, reads and events all arrive later, as they do in the browser.
 */
type Changes = Record<string, { oldValue?: unknown; newValue?: unknown }>
type StorageListener = (changes: Changes) => void

const scope = globalThis as unknown as Record<string, unknown>
const replaced = [
  'window',
  'document',
  'localStorage',
  'chrome',
  'browser',
  'IS_REACT_ACT_ENVIRONMENT',
]
const before = new Map(replaced.map((name) => [name, scope[name]]))

let saved: Record<string, unknown> = {}
let remembered = new Map<string, string>()
let storageListeners: StorageListener[] = []
let writes: Record<string, unknown>[] = []
let failWrites = false
let systemIsDark = false
let systemListeners: (() => void)[] = []

const later = () => new Promise((resolve) => setTimeout(resolve, 1))

/** What another Roo page's write looks like from here. */
async function writeStorage(values: Record<string, unknown>) {
  const changes: Changes = {}
  for (const [key, newValue] of Object.entries(values)) {
    if (saved[key] === newValue) continue
    changes[key] = { oldValue: saved[key], newValue }
    saved[key] = newValue
  }
  setTimeout(() => {
    for (const listener of storageListeners) listener(changes)
  }, 2)
}

const local = {
  get: async (keys: string | string[]) => {
    const wanted = Array.isArray(keys) ? keys : [keys]
    const answer = Object.fromEntries(
      wanted.filter((key) => key in saved).map((key) => [key, saved[key]]),
    )
    await later()
    return answer
  },
  set: async (values: Record<string, unknown>) => {
    await later()
    if (failWrites) throw new Error('disk full')
    writes.push(values)
    await writeStorage(values)
  },
  onChanged: {
    addListener: (listener: StorageListener) => storageListeners.push(listener),
    removeListener: () => {},
  },
}
// The storage library keeps the first browser it sees, so there is only one.
const extensionApi = { runtime: { id: 'roo' }, storage: { local } }

function setUpPage() {
  const { window, document } = parseHTML(
    '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
  )
  systemListeners = []
  storageListeners = []
  Object.assign(window, {
    matchMedia: () => ({
      get matches() {
        return systemIsDark
      },
      addEventListener: (_type: string, listener: () => void) =>
        systemListeners.push(listener),
      removeEventListener: () => {},
    }),
  })
  scope.window = window
  scope.document = document
  scope.localStorage = {
    getItem: (key: string) => remembered.get(key) ?? null,
    setItem: (key: string, value: string) => remembered.set(key, value),
  }
  scope.chrome = scope.browser = extensionApi
  scope.IS_REACT_ACT_ENVIRONMENT = true
}

let React: typeof import('react')
let createRoot: typeof import('react-dom/client').createRoot
let createAppearanceStore: typeof import('@/lib/theme/appearance-store').createAppearanceStore
let AppearanceProvider: typeof import('@/components/theme-provider').AppearanceProvider
let useTheme: typeof import('@/components/theme-provider').useTheme
let LookCard: FC
let unmount: (() => Promise<void>) | undefined

beforeAll(async () => {
  setUpPage()
  React = await import('react')
  ;({ createRoot } = await import('react-dom/client'))
  ;({ createAppearanceStore } = await import('@/lib/theme/appearance-store'))
  ;({ AppearanceProvider, useTheme } = await import(
    '@/components/theme-provider'
  ))
  ;({ LookCard } = await import('./LookCard'))
})

beforeEach(() => {
  saved = {}
  remembered = new Map()
  writes = []
  failWrites = false
  systemIsDark = false
})

afterEach(async () => {
  // Let this test's writes land before the next one resets storage.
  await settle()
  await unmount?.()
  unmount = undefined
})

// Other test files may share this process: leave no page globals behind.
afterAll(() => {
  for (const [name, value] of before) {
    if (value === undefined) delete scope[name]
    else scope[name] = value
  }
})

const settle = () =>
  React.act(async () => {
    for (let i = 0; i < 12; i++) await later()
  })

/** The sun icon and the side panel's Theme menu both call this. */
let menuSetTheme: (theme: 'light' | 'dark' | 'system') => void

/** Opens the Appearance page as a freshly loaded page. */
async function openPage({ wait = true } = {}) {
  setUpPage()
  const container = document.getElementById('root') as HTMLElement
  const Menu: FC = () => {
    menuSetTheme = useTheme().setTheme
    return null
  }
  const root = createRoot(container)
  const store = createAppearanceStore()
  await React.act(async () => {
    root.render(
      <AppearanceProvider store={store}>
        <LookCard />
        <Menu />
      </AppearanceProvider>,
    )
  })
  unmount = async () => {
    await React.act(async () => root.unmount())
  }
  if (wait) await settle()
}

const radios = () =>
  [...document.querySelectorAll('input[type=radio]')] as HTMLInputElement[]
const radio = (label: string) => {
  const match = radios().find((r) => r.getAttribute('aria-label') === label)
  if (!match) throw new Error(`No radio called "${label}"`)
  return match
}
const isChecked = (r: HTMLInputElement) =>
  r.checked || r.hasAttribute('checked')
const checkedIn = (name: string) =>
  radios()
    .filter((r) => r.getAttribute('name') === name && isChecked(r))
    .map((r) => r.getAttribute('aria-label'))
const highlighted = () =>
  [...document.querySelectorAll('label.ring-2 input')].map((r) =>
    r.getAttribute('aria-label'),
  )
const pageClasses = () => [...document.documentElement.classList].sort()

const click = async (label: string) => {
  await React.act(async () => {
    radio(label).dispatchEvent(
      new (window as unknown as { Event: typeof Event }).Event('click', {
        bubbles: true,
      }),
    )
  })
}

const changeSystem = async (dark: boolean) => {
  systemIsDark = dark
  await React.act(async () => {
    for (const listener of systemListeners) listener()
  })
}

describe('1. the Mode choice', () => {
  it('offers System, Light and Dark and shows the saved mode', async () => {
    saved = { theme: 'dark' }
    await openPage()
    const group = document.querySelector('[role=radiogroup][aria-label=Mode]')
    expect(
      [...(group?.querySelectorAll('input') ?? [])].map((r) =>
        r.getAttribute('aria-label'),
      ),
    ).toEqual(['System', 'Light', 'Dark'])
    expect(checkedIn('roo-mode')).toEqual(['Dark'])
  })

  it('shows System for someone who never chose', async () => {
    await openPage()
    expect(checkedIn('roo-mode')).toEqual(['System'])
    expect(writes).toEqual([])
  })

  it('changes and saves the mode, and keeps both looks', async () => {
    saved = { theme: 'light', darkLook: 'black', lightLook: 'white' }
    await openPage()
    await click('Dark')
    expect(checkedIn('roo-mode')).toEqual(['Dark'])
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-white'])
    await settle()
    expect(saved).toEqual({
      theme: 'dark',
      darkLook: 'black',
      lightLook: 'white',
    })
  })
})

describe('2. clicking a look card', () => {
  it('switches to its mode and applies the look at once', async () => {
    saved = { theme: 'light', lightLook: 'white' }
    await openPage()
    await click('Pure black, Dark mode')
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-white'])
    expect(checkedIn('roo-mode')).toEqual(['Dark'])
    expect(highlighted()).toEqual(['Dark', 'Pure black, Dark mode'])
  })

  it('saves mode and look in one write, so no page sees half of it', async () => {
    saved = { theme: 'light' }
    await openPage()
    await click('Neutral glass, Dark mode')
    await settle()
    expect(writes).toEqual([{ theme: 'dark', darkLook: 'neutral' }])
  })

  it('leaves System when the look System is showing is clicked', async () => {
    saved = { theme: 'system' }
    await openPage()
    expect(checkedIn('roo-look')).toEqual(['Blue glow, Light mode'])
    await click('Blue glow, Light mode')
    expect(checkedIn('roo-mode')).toEqual(['Light'])
  })
})

describe('3. only the look on screen is selected', () => {
  it('never selects a dark and a light card together', async () => {
    saved = { theme: 'light', darkLook: 'black', lightLook: 'white' }
    await openPage()
    expect(highlighted()).toEqual(['Light', 'Plain white, Light mode'])
    await click('Pure black, Dark mode')
    expect(checkedIn('roo-look')).toEqual(['Pure black, Dark mode'])
    await settle()
    expect(checkedIn('roo-look')).toEqual(['Pure black, Dark mode'])
  })

  it('remembers the other mode’s look', async () => {
    saved = { theme: 'light', lightLook: 'white' }
    await openPage()
    await click('Pure black, Dark mode')
    await settle()
    await click('Light')
    expect(checkedIn('roo-look')).toEqual(['Plain white, Light mode'])
  })

  it('follows the system in System mode', async () => {
    saved = { theme: 'system', darkLook: 'neutral', lightLook: 'white' }
    systemIsDark = true
    await openPage()
    expect(highlighted()).toEqual(['System', 'Neutral glass, Dark mode'])
    await changeSystem(false)
    expect(highlighted()).toEqual(['System', 'Plain white, Light mode'])
    expect(pageClasses()).toContain('light')
    expect(pageClasses()).not.toContain('dark')
  })
})

describe('4. it stays right', () => {
  it('follows the sun icon and the side panel menu', async () => {
    saved = { theme: 'light' }
    await openPage()
    await React.act(async () => menuSetTheme('dark'))
    expect(highlighted()).toEqual(['Dark', 'Blue glow, Dark mode'])
  })

  it('follows a choice made in another tab', async () => {
    saved = { theme: 'light' }
    await openPage()
    await writeStorage({ theme: 'dark', darkLook: 'black' })
    await settle()
    expect(highlighted()).toEqual(['Dark', 'Pure black, Dark mode'])
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-glow'])
  })

  it('ignores the system while a mode is chosen', async () => {
    saved = { theme: 'light' }
    await openPage()
    await changeSystem(true)
    expect(pageClasses()).toContain('light')
  })

  it('keeps a click made before the saved choice has loaded', async () => {
    saved = { theme: 'light' }
    await openPage({ wait: false })
    await click('Pure black, Dark mode')
    const seen = new Set<string>()
    for (let i = 0; i < 12; i++) {
      await React.act(async () => void (await later()))
      seen.add(pageClasses().join(' '))
    }
    expect([...seen]).toEqual(['dark roo-dark-black roo-light-glow'])
  })

  it('never goes back to an earlier look during fast clicks', async () => {
    saved = { theme: 'light' }
    await openPage()
    await click('Pure black, Dark mode')
    await click('Neutral, Light mode')
    await click('Neutral glass, Dark mode')
    const seen = new Set<string>()
    for (let i = 0; i < 20; i++) {
      await React.act(async () => void (await later()))
      seen.add(pageClasses().join(' '))
    }
    expect([...seen]).toEqual(['dark roo-dark-neutral roo-light-neutral'])
    expect(saved).toEqual({
      theme: 'dark',
      darkLook: 'neutral',
      lightLook: 'neutral',
    })
  })

  it('opens the next page right before extension storage answers', async () => {
    saved = { theme: 'light' }
    await openPage()
    await click('Pure black, Dark mode')
    await settle()
    await unmount?.()
    await openPage({ wait: false })
    expect(pageClasses()).toEqual(['dark', 'roo-dark-black', 'roo-light-glow'])
    expect(checkedIn('roo-mode')).toEqual(['Dark'])
  })

  it('goes back to what is saved when saving fails', async () => {
    saved = { theme: 'light' }
    await openPage()
    failWrites = true
    await click('Pure black, Dark mode')
    await settle()
    expect(highlighted()).toEqual(['Light', 'Blue glow, Light mode'])
    expect(pageClasses()).toContain('light')
  })
})

describe('5. keyboard and screen readers', () => {
  it('has two groups of real radios, each with one checked', async () => {
    await openPage()
    for (const theme of ['Light', 'Dark', 'System']) {
      await click(theme)
      expect(checkedIn('roo-mode')).toHaveLength(1)
      expect(checkedIn('roo-look')).toHaveLength(1)
    }
    const groups = [...document.querySelectorAll('[role=radiogroup]')]
    expect(
      groups.map((group) => [
        group.getAttribute('aria-label'),
        new Set(
          [...group.querySelectorAll('input[type=radio]')].map((r) =>
            r.getAttribute('name'),
          ),
        ).size,
      ]),
    ).toEqual([
      ['Mode', 1],
      ['Look', 1],
    ])
  })

  it('gives every radio its own name', async () => {
    await openPage()
    const names = radios().map((r) => r.getAttribute('aria-label'))
    expect(new Set(names).size).toBe(names.length)
  })
})
