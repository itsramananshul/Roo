import { afterAll, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

mock.module('@/styles/global.css', () => ({}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))
mock.module('./MicPermissionPage', () => ({ MicPermissionPage: () => null }))

const scope = globalThis as unknown as Record<string, unknown>
const replaced = ['window', 'document', 'localStorage', 'chrome', 'browser']
const before = new Map(replaced.map((name) => [name, scope[name]]))

// Other test files may share this process: leave no page globals behind.
afterAll(async () => {
  // React still has a task queued that reads window.
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (const [name, value] of before) {
    if (value === undefined) delete scope[name]
    else scope[name] = value
  }
})

it('shows the saved look when the remembered one is out of date', async () => {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  )
  Object.assign(window, {
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  })
  const remembered = new Map([['roo-appearance', '{"theme":"light"}']])
  const saved: Record<string, string> = { theme: 'dark', darkLook: 'black' }
  Object.assign(scope, {
    window,
    document,
    localStorage: {
      getItem: (key: string) => remembered.get(key) ?? null,
      setItem: (key: string, value: string) => remembered.set(key, value),
      removeItem: (key: string) => remembered.delete(key),
    },
  })
  scope.chrome = scope.browser = {
    runtime: { id: 'roo' },
    storage: {
      local: {
        get: async (keys: string | string[]) =>
          Object.fromEntries([keys].flat().map((key) => [key, saved[key]])),
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    },
    offscreen: { hasDocument: async () => false },
  }

  await import('./main')
  const { classList } = document.documentElement
  for (let i = 0; i < 100 && !classList.contains('dark'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect([...classList].sort()).toEqual([
    'dark',
    'roo-dark-black',
    'roo-light-glow',
  ])
})
