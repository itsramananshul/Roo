import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { Theme } from './appearance'
import type { AppearanceStore } from './appearance-store'

const logged: unknown[] = []
mock.module('@/lib/log-error', () => ({
  logError: (error: unknown) => logged.push(error),
}))

/**
 * Runs the real store and storage library against a stand-in for the browser
 * with its own Mode setting. As in the browser every answer arrives later, and
 * a changed setting comes back to the pages as a changed color scheme.
 */
type Changes = Record<string, { oldValue?: unknown; newValue?: unknown }>
type Call = (...args: never[]) => void

const PREF = 'browser.theme.color_scheme2'
const [SYSTEM, LIGHT, DARK] = [0, 1, 2]

/** One browser profile: its own settings, extension storage and pages. */
function newProfile() {
  return {
    browserMode: LIGHT as unknown,
    saved: {} as Record<string, unknown>,
    remembered: new Map<string, string>(),
    writes: [] as Record<string, unknown>[],
    sets: [] as unknown[],
    colorListeners: [] as (() => void)[],
    storageListeners: [] as ((changes: Changes) => void)[],
    lastTask: Promise.resolve() as Promise<unknown>,
    hiddenPages: 0,
  }
}
let profile = newProfile()
let computerIsDark = false
let failWrites = false
/** What an older browser answers: an error, or it has no such function. */
let refuses: 'nothing' | 'set' | 'all' = 'nothing'
/** Set: the next getPref answers only after this, with the value from before. */
let holdNextGet: Promise<void> | undefined

const scope = globalThis as unknown as Record<string, unknown>
const replaced = [
  'window',
  'document',
  'localStorage',
  'navigator',
  'chrome',
  'browser',
  'defineUnlistedScript',
]
const before = new Map(replaced.map((name) => [name, scope[name]]))
afterAll(() => {
  for (const [name, value] of before) {
    if (value === undefined) delete scope[name]
    else scope[name] = value
  }
})

const later = () => new Promise<void>((resolve) => setTimeout(resolve, 1))
const settle = async () => {
  for (let i = 0; i < 25; i++) await later()
}

const browserIsDark = (of: typeof profile) =>
  of.browserMode === DARK || (of.browserMode === SYSTEM && computerIsDark)

/** Changes the setting; the pages hear of it only if the colors change. */
function setBrowserMode(mode: number, of = profile) {
  const wasDark = browserIsDark(of)
  of.browserMode = mode
  if (browserIsDark(of) === wasDark) return
  setTimeout(() => {
    for (const listener of of.colorListeners) listener()
  }, 2)
}

const runtime: { id: string; lastError?: { message: string } } = { id: 'roo' }
function answer(callback: Call, value: unknown, error?: string) {
  if (error) runtime.lastError = { message: error }
  callback(value as never)
  runtime.lastError = undefined
}

const rooApi = {
  getPref: async (name: string, callback: Call) => {
    const { browserMode } = profile
    const held = holdNextGet
    holdNextGet = undefined
    await (held ?? later())
    if (refuses === 'all' || name !== PREF) {
      answer(callback, undefined, 'Only roo.* preferences can be read')
    } else {
      answer(callback, { key: name, type: 'number', value: browserMode })
    }
  },
  setPref: async (name: string, value: number, callback: Call) => {
    const of = profile
    await later()
    if (refuses !== 'nothing' || name !== PREF) {
      answer(callback, undefined, 'Only roo.* preferences can be modified')
      return
    }
    of.sets.push(value)
    setBrowserMode(value, of)
    answer(callback, true)
  },
}

const extensionApi: Record<string, unknown> = {
  runtime,
  storage: {
    local: {
      get: async (keys: string | string[]) => {
        const { saved } = profile
        const found = [keys].flat().filter((key) => key in saved)
        const values = Object.fromEntries(found.map((key) => [key, saved[key]]))
        await later()
        return values
      },
      set: async (values: Record<string, unknown>) => {
        const { saved, writes, storageListeners } = profile
        await later()
        if (failWrites) throw new Error('disk full')
        writes.push(values)
        const changes: Changes = {}
        for (const [key, newValue] of Object.entries(values)) {
          if (saved[key] === newValue) continue
          changes[key] = { oldValue: saved[key], newValue }
          saved[key] = newValue
        }
        setTimeout(() => {
          for (const listener of storageListeners) listener(changes)
        }, 2)
      },
      onChanged: {
        addListener: (listener: (changes: Changes) => void) =>
          profile.storageListeners.push(listener),
        removeListener: () => {},
      },
    },
  },
  offscreen: {
    Reason: { MATCH_MEDIA: 'MATCH_MEDIA' },
    hasDocument: async () => profile.hiddenPages > 0,
    createDocument: async () => {
      const { remembered } = profile
      profile.hiddenPages = 1
      remembered.set('roo-computer-is-dark', String(computerIsDark))
      window.dispatchEvent(
        Object.assign(new (window as unknown as Window2).Event('storage'), {
          key: 'roo-computer-is-dark',
        }),
      )
    },
    closeDocument: async () => {
      profile.hiddenPages = 0
    },
  },
}
type Window2 = { Event: typeof Event }

Object.assign(scope, {
  navigator: {
    locks: {
      // Web Locks: one task at a time, in the order they were asked for.
      request: (_name: string, task: () => Promise<unknown>) => {
        const result = profile.lastTask.then(task)
        profile.lastTask = result.catch(() => {})
        return result
      },
    },
  },
  localStorage: {
    getItem: (key: string) => profile.remembered.get(key) ?? null,
    setItem: (key: string, value: string) => profile.remembered.set(key, value),
    removeItem: (key: string) => profile.remembered.delete(key),
  },
  defineUnlistedScript: (main: () => void) => main,
})
scope.chrome = scope.browser = extensionApi

const matchMedia = () => {
  const of = profile
  return {
    get matches() {
      return browserIsDark(of)
    },
    addEventListener: (_type: string, listener: () => void) =>
      of.colorListeners.push(listener),
  }
}

function newDocument() {
  const { window, document } = parseHTML('<html><head></head></html>')
  Object.assign(window, { matchMedia })
  Object.assign(scope, { window, document })
}

interface RooWindow {
  store: AppearanceStore
  /** Every mode this window has shown, without repeats in a row. */
  shown: (string | null)[]
  theme: () => Theme | null | undefined
}

async function openWindow({ wait = true } = {}): Promise<RooWindow> {
  const { createAppearanceStore } = await import('./appearance-store')
  const store = createAppearanceStore()
  const shown: (string | null)[] = []
  const note = () => {
    const { mode } = store.getState()
    if (mode && shown.at(-1) !== mode) shown.push(mode)
  }
  note()
  store.subscribe(note)
  if (wait) await settle()
  return { store, shown, theme: () => store.getState().appearance?.theme }
}

/** Roo's pages are gone, as after quitting; what is saved stays. */
function closeAll() {
  profile.colorListeners = []
  profile.storageListeners = []
  profile.hiddenPages = 0
  newDocument()
}

const comeBack = async (how: 'focus' | 'visibilitychange') => {
  const { Event } = window as unknown as Window2
  if (how === 'focus') window.dispatchEvent(new Event('focus'))
  else {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  await settle()
}

beforeEach(() => {
  profile = newProfile()
  computerIsDark = false
  failWrites = false
  refuses = 'nothing'
  holdNextGet = undefined
  logged.length = 0
  extensionApi.roo = rooApi
  newDocument()
})

describe('choosing in Roo', () => {
  it('gives the browser 0, 1 and 2 for System, Light and Dark', async () => {
    const { store } = await openWindow()
    for (const theme of ['dark', 'system', 'light'] as const) {
      await store.choose({ theme })
    }
    expect(profile.sets).toEqual([DARK, SYSTEM, LIGHT])
  })

  it('takes the browser along when a look card switches the mode', async () => {
    const { store } = await openWindow()
    await store.choose({ theme: 'dark', darkLook: 'black' })
    expect(profile.browserMode).toBe(DARK)
    // Another dark look is no reason to redraw every browser window.
    await store.choose({ theme: 'dark', darkLook: 'neutral' })
    expect(profile.sets).toEqual([DARK])
  })

  it('changes once, without a flash or a loop, in two windows', async () => {
    const one = await openWindow()
    const two = await openWindow()
    await one.store.choose({ theme: 'dark' })
    await settle()
    expect([one.shown, two.shown]).toEqual([
      ['light', 'dark'],
      ['light', 'dark'],
    ])
    expect([one.theme(), two.theme()]).toEqual(['dark', 'dark'])
    expect(profile.sets).toEqual([DARK])
    const writes = profile.writes.length
    await comeBack('focus')
    expect(profile.sets).toEqual([DARK])
    expect(profile.writes).toHaveLength(writes)
  })

  it('ends with the last of several fast choices in two windows', async () => {
    const one = await openWindow()
    const two = await openWindow()
    for (let round = 0; round < 5; round++) {
      void one.store.choose({ theme: 'dark' })
      await later()
      void two.store.choose({ theme: 'light' })
      await later()
      void one.store.choose({ theme: 'system' })
      await later()
      void two.store.choose({ theme: 'dark' })
      await settle()
      expect(profile.browserMode).toBe(DARK)
      expect(profile.saved.theme).toBe('dark')
      expect([one.theme(), two.theme()]).toEqual(['dark', 'dark'])
      await one.store.choose({ theme: 'light' })
      await settle()
    }
  })

  it('never lets a page that looks in between undo a choice', async () => {
    const one = await openWindow()
    const two = await openWindow()
    for (let wait = 0; wait < 8; wait++) {
      const theme = wait % 2 ? 'light' : 'dark'
      void one.store.choose({ theme })
      for (let i = 0; i < wait; i++) await later()
      await comeBack('focus')
      expect([one.theme(), two.theme()]).toEqual([theme, theme])
      expect(profile.browserMode).toBe(theme === 'dark' ? DARK : LIGHT)
    }
    expect(profile.sets).toHaveLength(8)
    expect(one.shown).toHaveLength(9)
    expect(two.shown).toHaveLength(9)
  })

  it('keeps a click when the browser answers late', async () => {
    await (await openWindow()).store.choose({ theme: 'dark' })
    closeAll()
    let release = () => {}
    holdNextGet = new Promise((resolve) => {
      release = resolve
    })
    const { store, shown, theme } = await openWindow()
    const choosing = store.choose({ theme: 'light' })
    await settle()
    release()
    await choosing
    await settle()
    expect(theme()).toBe('light')
    expect(shown).toEqual(['dark', 'light'])
    expect(profile.browserMode).toBe(LIGHT)
  })

  it('keeps the mode when the browser took it but saving failed', async () => {
    const { store, shown, theme } = await openWindow()
    failWrites = true
    await store.choose({ theme: 'dark' })
    await settle()
    expect(theme()).toBe('dark')
    expect(shown).toEqual(['light', 'dark'])
  })
})

describe('changing it in the browser’s own settings', () => {
  it('follows at once when the colors change', async () => {
    const { store, shown, theme } = await openWindow()
    await store.choose({ theme: 'light' })
    setBrowserMode(DARK)
    await settle()
    expect(theme()).toBe('dark')
    expect(shown).toEqual(['light', 'dark'])
    expect(profile.sets).toEqual([])
  })

  for (const how of ['focus', 'visibilitychange'] as const) {
    it(`sees a change without other colors on ${how}`, async () => {
      const { theme } = await openWindow()
      setBrowserMode(SYSTEM)
      await settle()
      expect(theme()).toBe('light')
      await comeBack(how)
      expect(theme()).toBe('system')
      expect(profile.hiddenPages).toBe(1)
    })
  }

  it('opens in it when it was changed while Roo’s pages were closed', async () => {
    await (await openWindow()).store.choose({ theme: 'dark' })
    closeAll()
    setBrowserMode(LIGHT)
    const themeBoot = (await import('@/entrypoints/theme-boot'))
      .default as unknown as () => void
    themeBoot()
    expect([...document.documentElement.classList]).toContain('light')
    const { shown, theme } = await openWindow()
    expect(shown).toEqual(['light'])
    expect(theme()).toBe('light')
    expect(profile.sets).toEqual([DARK])
  })

  it('keeps a change made in the browser while Roo was closed', async () => {
    const { store } = await openWindow()
    // Hold the browser's answer so Roo can be closed the moment the choice
    // is saved, before it looks at the browser again.
    let release = () => {}
    holdNextGet = new Promise((resolve) => {
      release = resolve
    })
    void store.choose({ theme: 'dark' })
    const saved = profile.lastTask
    await settle()
    release()
    await saved
    expect(profile.saved.theme).toBe('dark')
    // Roo is closed at once; nothing left of it may write after the save.
    refuses = 'all'
    closeAll()
    await settle()
    refuses = 'nothing'
    setBrowserMode(LIGHT)
    const { theme } = await openWindow()
    expect(theme()).toBe('light')
    expect(profile.browserMode).toBe(LIGHT)
  })

  it('lets the last one win, whichever side it was', async () => {
    const { store, theme } = await openWindow()
    await store.choose({ theme: 'dark' })
    setBrowserMode(LIGHT)
    await settle()
    expect(theme()).toBe('light')
    await store.choose({ theme: 'dark' })
    await settle()
    expect(profile.browserMode).toBe(DARK)
    setBrowserMode(SYSTEM)
    await settle()
    expect(theme()).toBe('system')
  })
})

describe('the first time', () => {
  it('copies a choice made in an older Roo to the browser', async () => {
    profile.saved = { theme: 'dark', darkLook: 'black' }
    const { theme } = await openWindow()
    expect(theme()).toBe('dark')
    expect(profile.sets).toEqual([DARK])
  })

  it('copies it once, also when two windows open together', async () => {
    profile.saved = { theme: 'dark' }
    await Promise.all([openWindow(), openWindow()])
    expect(profile.sets).toEqual([DARK])
  })

  it('never copies it again over a newer choice in the browser', async () => {
    profile.saved = { theme: 'dark' }
    await openWindow()
    closeAll()
    setBrowserMode(LIGHT)
    const { theme } = await openWindow()
    expect(theme()).toBe('light')
    await comeBack('focus')
    expect(profile.sets).toEqual([DARK])
    expect(profile.browserMode).toBe(LIGHT)
  })

  it('counts a browser that already has the same mode as copied', async () => {
    profile.saved = { theme: 'light' }
    await openWindow()
    setBrowserMode(DARK)
    await settle()
    expect(profile.sets).toEqual([])
    expect(profile.browserMode).toBe(DARK)
  })

  it('passes on a choice the browser never got', async () => {
    // Roo was closed between saving the choice and telling the browser.
    profile.saved = { theme: 'dark', sharedTheme: 'light' }
    const { theme } = await openWindow()
    expect(theme()).toBe('dark')
    expect(profile.browserMode).toBe(DARK)
  })
})

describe('someone who never chose', () => {
  it('stays Light in a new Roo, also on a dark computer', async () => {
    computerIsDark = true
    const { shown, theme } = await openWindow()
    expect(theme()).toBe('light')
    expect(shown).toEqual(['light'])
    expect(profile.sets).toEqual([])
    expect(profile.hiddenPages).toBe(0)
  })

  it('sees what the browser is set to', async () => {
    profile.browserMode = SYSTEM
    computerIsDark = true
    const { shown, theme } = await openWindow()
    expect(theme()).toBe('system')
    expect(shown).toEqual(['dark'])
    expect(profile.sets).toEqual([])
  })
})

describe('a browser without this', () => {
  for (const [name, set] of [
    [
      'answers with an error',
      () => {
        refuses = 'all'
      },
    ],
    [
      'has no such function',
      () => {
        delete extensionApi.roo
      },
    ],
    [
      'has an unknown mode',
      () => {
        profile.browserMode = 7
      },
    ],
    [
      'can be read but not set',
      () => {
        refuses = 'set'
      },
    ],
  ] as const) {
    it(`works as before, without a message, when it ${name}`, async () => {
      profile.saved = { theme: 'light' }
      set()
      const { store, shown, theme } = await openWindow()
      await store.choose({ theme: 'dark', darkLook: 'black' })
      await settle()
      await comeBack('focus')
      expect(theme()).toBe('dark')
      expect(shown).toEqual(['light', 'dark'])
      expect(profile.saved).toMatchObject({ theme: 'dark', darkLook: 'black' })
      closeAll()
      expect((await openWindow()).shown).toEqual(['dark'])
      expect(profile.sets).toEqual([])
      expect(logged).toEqual([])
    })
  }

  it('saves nothing extra', async () => {
    refuses = 'all'
    const { store } = await openWindow()
    expect(profile.writes).toEqual([])
    await store.choose({ theme: 'dark' })
    expect(profile.writes).toEqual([{ theme: 'dark' }])
  })
})

it('keeps two profiles apart', async () => {
  const work = profile
  const one = await openWindow()
  await one.store.choose({ theme: 'dark' })
  await settle()
  profile = newProfile()
  const two = await openWindow()
  await two.store.choose({ theme: 'light' })
  await two.store.choose({ theme: 'system' })
  await settle()
  expect([one.theme(), two.theme()]).toEqual(['dark', 'system'])
  expect([work.browserMode, profile.browserMode]).toEqual([DARK, SYSTEM])
  expect(work.sets).toEqual([DARK])
})
