import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { fetchMarkup } from './ax-tree'

interface Sheet {
  rules: string[]
  /** Added by script, with no <style> of its own. */
  adopted?: boolean
  /** The text of its <style>; empty when script put in the rules. */
  text?: string
  otherSite?: boolean
  disabled?: boolean
}

/** Reads a page of this markup, these style sheets and this address. */
function read(outerHTML: string, sheets: Sheet[] = [], URL = 'about:blank') {
  const sheetOf = (sheet: Sheet) => ({
    disabled: !!sheet.disabled,
    media: { mediaText: '' },
    ownerNode: sheet.adopted
      ? null
      : { localName: 'style', textContent: sheet.text ?? 'body{}' },
    get cssRules() {
      if (sheet.otherSite) throw new Error('SecurityError')
      return sheet.rules.map((cssText) => ({ cssText }))
    },
  })
  const page = {
    URL,
    styleSheets: sheets.filter((each) => !each.adopted).map(sheetOf),
    adoptedStyleSheets: sheets.filter((each) => each.adopted).map(sheetOf),
    querySelectorAll: () => [],
  }
  return fetchMarkup({
    Accessibility: {
      getRootAXNode: async () => ({ node: { backendDOMNodeId: 1 } }),
    },
    DOM: {
      getOuterHTML: async () => ({ outerHTML }),
      resolveNode: async () => ({ object: { objectId: 'document' } }),
    },
    Runtime: {
      callFunctionOn: async (p: {
        functionDeclaration: string
        arguments: { value: unknown }[]
      }) => ({
        result: {
          value: new Function(`return (${p.functionDeclaration})`)().call(
            page,
            ...p.arguments.map((each) => each.value),
          ),
        },
      }),
    },
  } as unknown as ProtocolApi)
}

describe('fetchMarkup', () => {
  test('is the same for the same page', async () => {
    const page = () => read('<b>1</b>', [{ rules: ['b{}'], adopted: true }])
    expect(await page()).toContain('<b>1</b>')
    expect(await page()).toBe(await page())
  })

  test('tells pages apart by the rules a script changed', async () => {
    const [red, blue] = ['b{color:red}', 'b{color:blue}']
    for (const kind of [{ adopted: true }, { text: '' }, {}]) {
      const was = await read('<b>1</b>', [{ rules: [red], ...kind }])
      const now = await read('<b>1</b>', [{ rules: [blue], ...kind }])
      const off = [{ rules: [red], ...kind, disabled: true }]
      expect(was).not.toBe(now)
      expect(was).not.toBe(await read('<b>1</b>', off))
    }
  })

  test('tells pages apart by their address', async () => {
    const page = (id: number) =>
      read('<b>1</b>', [], `https://a.test/?id=${id}`)
    expect(await page(1)).toBe(await page(1))
    expect(await page(1)).not.toBe(await page(2))
  })

  test('is unknown when a frame or a picture may hold the difference', async () => {
    for (const tag of [
      '<canvas width="9">',
      '<iframe title="Message body">',
      '<IFRAME>',
      '<frame src="/mail">',
      '<object data="/mail">',
      '<embed src="/mail">',
      '<video autoplay>',
    ]) {
      expect(await read(`<p>${tag}</p>`)).toBeUndefined()
    }
    expect(await read('<p>an iframe &lt;iframe></p>')).toBeDefined()
  })

  test('is unknown when a script made more rules than can be read', async () => {
    const rules = Array<string>(2_001).fill('b{}')
    expect(await read('', [{ rules, adopted: true }])).toBeUndefined()
    // Large sheets the page came with, and those of other sites, are no reason.
    const loaded = [{ rules }, { rules: [], otherSite: true }]
    expect(await read('', loaded)).toBeDefined()
    // Nor do they keep a changed one from being seen.
    const small = (rule: string) => ({ rules: [rule], adopted: true })
    expect(await read('', [...loaded, small('b{}')])).not.toBe(
      await read('', [...loaded, small('i{}')]),
    )
  })
})
