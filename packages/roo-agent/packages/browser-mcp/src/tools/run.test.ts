import { describe, expect, it } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { run } from './run'

const session = {} as unknown as BrowserSession

function textOf(result: { content?: Array<{ type: string; text?: string }> }) {
  return (result.content ?? []).map((part) => part.text ?? '').join('\n')
}

async function withRooDir<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'run-test-'))
  process.env.ROO_DIR = rooDir
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(rooDir, { recursive: true, force: true })
  }
}

const savedPath = (text: string) => {
  const path = /saved to: ([^\n]+)/.exec(text)?.[1]
  if (!path) throw new Error('no saved path')
  return path
}

describe('run', () => {
  for (const code of [
    'return document.title',
    'return window.location.href',
    'await page.click("#submit")',
    'return $("a").length',
    'return $$("a").length',
  ]) {
    it(`points page JavaScript at evaluate: ${code}`, async () => {
      const result = await executeTool(run, { code }, { session })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not inside the page')
      expect(textOf(result)).toContain('evaluate tool')
    })
  }

  it('does not end at once for a timeout past the timer limit', async () => {
    const result = await executeTool(
      run,
      {
        code: 'await new Promise((resolve) => setTimeout(resolve, 300)); return 1',
        timeout: 3_000_000_000,
      },
      { session },
    )
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('return: 1')
  })

  it('adds no hint to other errors', async () => {
    const result = await executeTool(
      run,
      { code: 'throw new Error("boom")' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('boom')
    expect(textOf(result)).not.toContain('evaluate tool')
  })

  it('returns a value', async () => {
    const result = await executeTool(run, { code: 'return 1 + 1' }, { session })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('return: 2')
  })

  it('supports console.table and console.dir without ending the script', async () => {
    for (const code of [
      'console.table([{ a: 1 }]); return 1',
      'console.dir({ a: 1 }); return 1',
    ]) {
      const result = await executeTool(run, { code }, { session })
      expect(result.isError).toBeFalsy()
      expect(textOf(result)).toContain('return: 1')
    }
  })
})

describe('run keeps collected values in its result', () => {
  it('handles big numbers, maps, sets, repeated items and real cycles', async () => {
    const big = await executeTool(
      run,
      { code: "return { id: 12345678901234567890n, name: 'Ann' }" },
      { session },
    )
    expect(textOf(big)).toContain('12345678901234567890')
    expect(textOf(big)).not.toContain('[object Object]')
    expect(
      String((big.structuredContent as { value?: string }).value),
    ).toContain('"id": "12345678901234567890"')

    const logged = await executeTool(
      run,
      { code: "console.log({ n: 5n, name: 'Ann' }); return 1" },
      { session },
    )
    expect(textOf(logged)).toContain('"n": "5"')
    expect(textOf(logged)).not.toContain('[object Object]')

    const repeated = await executeTool(
      run,
      { code: 'const a = { x: 1 }; return [a, a, { again: a }]' },
      { session },
    )
    const repeatedValue = String(
      (repeated.structuredContent as { value?: string }).value,
    )
    expect(repeatedValue).not.toContain('[Circular]')
    expect(repeatedValue.match(/"x": 1/g)?.length).toBe(3)

    const circular = await executeTool(
      run,
      { code: 'const a = { x: 1 }; a.self = a; return a' },
      { session },
    )
    expect(textOf(circular)).toContain('[Circular]')
    expect(textOf(circular)).toContain('"x": 1')

    const collections = await executeTool(
      run,
      {
        code: "return { m: new Map([['price', 9]]), s: new Set([1, 2]) }",
      },
      { session },
    )
    const collectionValue = String(
      (collections.structuredContent as { value?: string }).value,
    )
    expect(collectionValue).toContain('"price": 9')
    expect(collectionValue).toMatch(/"s": \[\s+1,\s+2\s+\]/)
  })
})

describe('run shows errors and thrown objects', () => {
  it('shows a logged or returned error reason', async () => {
    const clickSession = {
      input: () => ({
        click: async () => {
          throw new Error('no such element')
        },
      }),
    } as unknown as BrowserSession
    const logged = await executeTool(
      run,
      {
        code: "try { await browser.input(1).click('e999') } catch (e) { console.log('click failed:', e) } return 1",
      },
      { session: clickSession },
    )
    expect(textOf(logged)).toContain('click failed:')
    expect(textOf(logged)).toContain('no such element')
    expect(textOf(logged)).not.toContain('{}')
    const returned = await executeTool(
      run,
      { code: "return new Error('Not signed in')" },
      { session },
    )
    expect(textOf(returned)).toContain('Not signed in')
    expect(textOf(returned)).not.toContain('return: {}')
    expect(
      String((returned.structuredContent as { value?: string }).value),
    ).toContain('Not signed in')
  })

  it('shows a thrown plain object with its fields', async () => {
    const result = await executeTool(
      run,
      { code: "throw { code: 401, message: 'Not signed in' }" },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('401')
    expect(textOf(result)).toContain('Not signed in')
    expect(textOf(result)).not.toContain('[object Object]')
  })
})

describe('run limits the size of its result', () => {
  it('cuts a huge return value and saves it to a file', async () => {
    await withRooDir(async () => {
      const result = await executeTool(
        run,
        { code: "return 'x'.repeat(20000)" },
        { session },
      )
      expect(result.isError).toBeFalsy()
      const text = textOf(result)
      expect(text.length).toBeLessThan(7_000)
      expect(readFileSync(savedPath(text), 'utf8')).toContain('x'.repeat(1_000))
      const structured = result.structuredContent as { value?: string }
      expect(String(structured.value).length).toBeLessThan(7_000)
    })
  })

  it('cuts huge logs and error text in the text and structured copy', async () => {
    await withRooDir(async () => {
      const result = await executeTool(
        run,
        {
          code: "console.log('y'.repeat(20000)); throw new Error('z'.repeat(20000))",
        },
        { session },
      )
      expect(result.isError).toBe(true)
      const text = textOf(result)
      expect(text.length).toBeLessThan(8_000)
      const full = readFileSync(savedPath(text), 'utf8')
      expect(full).toContain('y'.repeat(1_000))
      expect(full).toContain('z'.repeat(1_000))
      const structured = result.structuredContent as {
        logs: string[]
        error?: string
      }
      expect(structured.logs.join('').length).toBeLessThan(7_000)
      expect(String(structured.error).length).toBeLessThan(7_000)
    })
  })
})

describe('run keeps its script apart from the server', () => {
  const clickLoop = `for (let i = 0; i < 40; i++) {
    await browser.input(1).click('e1')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }`
  const clicker = () => {
    const page = { clicks: 0 }
    const session = {
      input: () => ({
        click: async () => {
          page.clicks++
        },
      }),
    } as unknown as BrowserSession
    return { page, session }
  }

  it('makes no more clicks after Stop', async () => {
    const { page, session } = clicker()
    const controller = new AbortController()
    const call = executeTool(
      run,
      { code: clickLoop },
      { session, signal: controller.signal },
    ).catch((error: Error) => error.name)
    while (page.clicks < 3) await Bun.sleep(5)
    controller.abort()
    expect(await call).toBe('AbortError')
    const atStop = page.clicks
    await Bun.sleep(300)
    expect(page.clicks).toBe(atStop)
  })

  it('makes no more clicks after its own time limit', async () => {
    const { page, session } = clicker()
    const result = await executeTool(
      run,
      { code: clickLoop, timeout: 250 },
      { session },
    )
    expect(textOf(result)).toContain('run exceeded 250ms')
    const atEnd = page.clicks
    await Bun.sleep(300)
    expect(page.clicks).toBe(atEnd)
  })

  it('reports an error in a timer as the result', async () => {
    const result = await executeTool(
      run,
      {
        code: `console.log('before')
setTimeout(() => { undefined.click() }, 10)
await new Promise((resolve) => setTimeout(resolve, 5000))`,
      },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('undefined is not an object')
    expect(textOf(result)).toContain('before')
  })

  it('ends an endless loop at its time limit while the server goes on', async () => {
    let beats = 0
    const beat = setInterval(() => beats++, 10)
    const result = await executeTool(
      run,
      {
        code: `let done = false
setTimeout(() => { done = true }, 10)
while (!done) {}`,
        timeout: 300,
      },
      { session },
    )
    clearInterval(beat)
    expect(textOf(result)).toContain('run exceeded 300ms')
    expect(beats).toBeGreaterThan(5)
  })
})

describe('the browser a run script gets', () => {
  class Shop {
    readonly #name = 'Shop'
    readonly opened: string[] = []
    title() {
      return this.#name
    }
    async open(url: string, options?: { onOpen?: (id: number) => void }) {
      options?.onOpen?.(7)
      this.opened.push(url)
      return { id: 7, tab: this, refs: new Map([['e1', { role: 'button' }]]) }
    }
    async fail() {
      throw Object.assign(new TypeError('no such page'), { code: 404 })
    }
    get data() {
      return Buffer.from('hi')
    }
    *rows() {
      yield { n: 1 }
      yield { n: 2 }
    }
  }
  const call = async (code: string, shop = new Shop()) =>
    textOf(
      await executeTool(
        run,
        { code },
        { session: { shop } as unknown as BrowserSession },
      ),
    )

  it('answers plain methods at once and keeps live objects live', async () => {
    const shop = new Shop()
    const text = await call(
      `const got = []
const title = browser.shop.title()
const page = await browser.shop.open('/a', { onOpen: (id) => got.push(id) })
await page.tab.open('/b')
return [title, got, page.id, page.refs.get('e1').role, page.tab === browser.shop,
  browser.shop.opened, browser.shop.data.toString(), [...browser.shop.rows()].map((r) => r.n),
  typeof browser.shop.missing, 'title' in browser.shop].join('|')`,
      shop,
    )
    expect(text).toContain(
      'return: "Shop|7|7|button|true|/a,/b|hi|1,2|undefined|true"',
    )
    expect(shop.opened).toEqual(['/a', '/b'])
  })

  it('passes errors on as errors', async () => {
    const text = await call(
      `try { await browser.shop.fail() } catch (e) {
  return [e instanceof Error, e.name, e.message, e.code].join('|')
}`,
    )
    expect(text).toContain('return: "true|TypeError|no such page|404"')
  })

  it('finishes steps the script started without waiting for them', async () => {
    const shop = new Shop()
    await call(
      `browser.shop.open('/a').then(() => browser.shop.open('/b'))
return 'started'`,
      shop,
    )
    for (let i = 0; i < 100 && shop.opened.length < 2; i++) await Bun.sleep(10)
    expect(shop.opened).toEqual(['/a', '/b'])
  })

  it('calls the browser as part of the same tool call', async () => {
    const caller = new AsyncLocalStorage<string>()
    const session = {
      who: () => caller.getStore(),
    } as unknown as BrowserSession
    const result = await caller.run('chat 1', () =>
      executeTool(
        run,
        {
          code: `await new Promise((resolve) => setTimeout(resolve, 20))
return browser.who()`,
        },
        { session },
      ),
    )
    expect(textOf(result)).toContain('return: "chat 1"')
  })
})

it('keeps toJSON values and __proto__ keys in run results', async () => {
  const url = await executeTool(
    run,
    { code: "return new URL('https://example.com/a')" },
    { session },
  )
  expect(textOf(url)).toContain('https://example.com/a')
  expect(String((url.structuredContent as { value?: string }).value)).toContain(
    'https://example.com/a',
  )
  const buffer = await executeTool(
    run,
    { code: "return Buffer.from('hi')" },
    { session },
  )
  expect(textOf(buffer)).toContain('"type": "Buffer"')
  const proto = await executeTool(
    run,
    { code: 'return JSON.parse(\'{"__proto__":{"x":1}}\')' },
    { session },
  )
  expect(textOf(proto)).toContain('"__proto__"')
  expect(
    String((proto.structuredContent as { value?: string }).value),
  ).toContain('"__proto__"')
})
