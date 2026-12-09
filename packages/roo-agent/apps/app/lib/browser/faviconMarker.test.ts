import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import {
  dotGeometry,
  drawMarkedIcon,
  ICON_SIZE,
  type IconPainter,
  isIconRel,
  MARK_COLOR,
  pickIconSource,
} from './faviconIcon'
import { ADDED_LINK_ATTR, FaviconMarker } from './faviconMarker'

const PAGE = 'https://shop.example/cart'

/** Observer stand-in: the test feeds mutation records by hand. */
class ManualObserver {
  static disconnected = 0
  observe() {}
  disconnect() {
    ManualObserver.disconnected++
  }
  takeRecords() {
    return []
  }
}

function setup(head: string) {
  const { document } = parseHTML(
    `<html><head>${head}</head><body></body></html>`,
  )
  const rendered: (string | null)[] = []
  let count = 0
  const marker = new FaviconMarker({
    document: document as unknown as Document,
    pageUrl: () => PAGE,
    render: async (source) => {
      rendered.push(source)
      count++
      return `data:image/png;base64,MARKED${count}`
    },
    MutationObserver: ManualObserver as unknown as typeof MutationObserver,
  })
  const icons = () =>
    [...document.querySelectorAll('link')].map((link) => ({
      rel: link.getAttribute('rel'),
      href: link.getAttribute('href'),
      type: link.getAttribute('type'),
    }))
  return { document, marker, rendered, icons }
}

function hrefChange(target: Element): MutationRecord {
  return {
    type: 'attributes',
    target,
    attributeName: 'href',
    addedNodes: [] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as unknown as MutationRecord
}

function added(node: Element): MutationRecord {
  return {
    type: 'childList',
    target: node.parentNode,
    addedNodes: [node] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as unknown as MutationRecord
}

describe('pickIconSource', () => {
  it('recognises icon links only', () => {
    expect(isIconRel('icon')).toBe(true)
    expect(isIconRel('Shortcut Icon')).toBe(true)
    expect(isIconRel('apple-touch-icon')).toBe(false)
    expect(isIconRel('mask-icon')).toBe(false)
    expect(isIconRel(null)).toBe(false)
  })

  it('prefers the smallest icon that fills the canvas, then vector', () => {
    expect(
      pickIconSource(
        [
          { href: '/16.png', sizes: '16x16' },
          { href: '/192.png', sizes: '192x192' },
          { href: '/48.png', sizes: '48x48' },
        ],
        PAGE,
      ),
    ).toBe('https://shop.example/48.png')
    expect(
      pickIconSource(
        [
          { href: '/16.png', sizes: '16x16' },
          { href: '/logo.svg', type: 'image/svg+xml' },
        ],
        PAGE,
      ),
    ).toBe('https://shop.example/logo.svg')
    // Only small ones: take the largest.
    expect(
      pickIconSource(
        [
          { href: '/16.png', sizes: '16x16' },
          { href: '/24.png', sizes: '24x24' },
        ],
        PAGE,
      ),
    ).toBe('https://shop.example/24.png')
  })

  it('falls back to /favicon.ico on the web and to nothing elsewhere', () => {
    expect(pickIconSource([], PAGE)).toBe('https://shop.example/favicon.ico')
    expect(pickIconSource([{ href: 'javascript:void 0' }], PAGE)).toBe(
      'https://shop.example/favicon.ico',
    )
    expect(pickIconSource([], 'file:///tmp/a.html')).toBeNull()
  })
})

describe('drawMarkedIcon', () => {
  function recorder() {
    const calls: string[] = []
    const painter = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalCompositeOperation: 'source-over',
      clearRect: () => calls.push('clear'),
      drawImage: () => calls.push('image'),
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => calls.push('stroke'),
      arc: (x: number, y: number, r: number) =>
        calls.push(`arc:${x.toFixed(1)},${y.toFixed(1)},${r.toFixed(1)}`),
      fill() {
        calls.push(`fill:${this.globalCompositeOperation}:${this.fillStyle}`)
      },
    }
    return { calls, painter }
  }

  it('draws the icon, cuts a ring and paints the orange dot top-right', () => {
    const { calls, painter } = recorder()
    drawMarkedIcon(
      painter as unknown as IconPainter,
      {} as CanvasImageSource,
      ICON_SIZE,
    )
    const dot = dotGeometry(ICON_SIZE)
    expect(dot.cx).toBeGreaterThan(ICON_SIZE / 2)
    expect(dot.cy).toBeLessThan(ICON_SIZE / 2)
    expect(calls[0]).toBe('clear')
    expect(calls[1]).toBe('image')
    expect(calls).toContain(
      `arc:${dot.cx.toFixed(1)},${dot.cy.toFixed(1)},${dot.cutRadius.toFixed(1)}`,
    )
    expect(calls.at(-1)).toBe(`fill:source-over:${MARK_COLOR}`)
    expect(calls.some((call) => call.startsWith('fill:destination-out'))).toBe(
      true,
    )
    expect(painter.globalCompositeOperation).toBe('source-over')
  })

  it('draws a neutral icon under the dot when the page has none', () => {
    const { calls, painter } = recorder()
    drawMarkedIcon(painter as unknown as IconPainter, null, ICON_SIZE)
    expect(calls).not.toContain('image')
    expect(calls).toContain('stroke')
    expect(calls.at(-1)).toBe(`fill:source-over:${MARK_COLOR}`)
  })
})

describe('FaviconMarker', () => {
  it("marks the page's icon links and restores them exactly", async () => {
    const { marker, rendered, icons } = setup(
      '<link rel="icon" href="/a.png" sizes="32x32"><link rel="shortcut icon" href="/favicon.ico" type="image/x-icon"><link rel="apple-touch-icon" href="/t.png">',
    )
    const before = icons()
    await marker.mark()
    expect(rendered).toEqual(['https://shop.example/a.png'])
    expect(icons()).toEqual([
      { rel: 'icon', href: 'data:image/png;base64,MARKED1', type: 'image/png' },
      {
        rel: 'shortcut icon',
        href: 'data:image/png;base64,MARKED1',
        type: 'image/png',
      },
      { rel: 'apple-touch-icon', href: '/t.png', type: null },
    ])
    marker.unmark()
    expect(icons()).toEqual(before)
    expect(marker.isMarked).toBe(false)
  })

  it('is idempotent while marked', async () => {
    const { marker, rendered } = setup('<link rel="icon" href="/a.png">')
    await marker.mark()
    await marker.mark()
    expect(rendered).toHaveLength(1)
  })

  it('adds its own icon link for a page without one and removes it after', async () => {
    const { document, marker, rendered, icons } = setup('')
    await marker.mark()
    expect(rendered).toEqual(['https://shop.example/favicon.ico'])
    const link = document.querySelector(`link[${ADDED_LINK_ATTR}]`)
    expect(link?.getAttribute('href')).toBe('data:image/png;base64,MARKED1')
    expect(link?.getAttribute('rel')).toBe('icon')
    marker.unmark()
    expect(icons()).toEqual([])
  })

  it('re-applies when the page swaps its icon, and restores the new one', async () => {
    const { document, marker, rendered, icons } = setup(
      '<link rel="icon" href="/a.png">',
    )
    await marker.mark()
    const link = document.querySelector('link') as unknown as Element
    // Our own write is not a page change.
    marker.onMutations([hrefChange(link)])
    expect(rendered).toHaveLength(1)

    link.setAttribute('href', '/unread.png')
    marker.onMutations([hrefChange(link)])
    await Promise.resolve()
    await Promise.resolve()
    expect(rendered).toEqual([
      'https://shop.example/a.png',
      'https://shop.example/unread.png',
    ])
    expect(link.getAttribute('href')).toBe('data:image/png;base64,MARKED2')
    marker.unmark()
    expect(icons()).toEqual([{ rel: 'icon', href: '/unread.png', type: null }])
  })

  it('takes over an icon link the page adds while marked', async () => {
    const { document, marker, rendered, icons } = setup('')
    await marker.mark()
    const link = document.createElement('link')
    link.setAttribute('rel', 'icon')
    link.setAttribute('href', '/late.png')
    document.head.appendChild(link)
    marker.onMutations([added(link as unknown as Element)])
    await Promise.resolve()
    await Promise.resolve()
    expect(rendered.at(-1)).toBe('https://shop.example/late.png')
    // Its own placeholder link gives way to the page's.
    expect(document.querySelector(`link[${ADDED_LINK_ATTR}]`)).toBeNull()
    marker.unmark()
    expect(icons()).toEqual([{ rel: 'icon', href: '/late.png', type: null }])
  })

  it('drops a render that finishes after unmark', async () => {
    const { document } = parseHTML(
      '<html><head><link rel="icon" href="/a.png"></head></html>',
    )
    let finish!: (url: string) => void
    const marker = new FaviconMarker({
      document: document as unknown as Document,
      pageUrl: () => PAGE,
      render: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
      MutationObserver: ManualObserver as unknown as typeof MutationObserver,
    })
    const marking = marker.mark()
    marker.unmark()
    finish('data:image/png;base64,LATE')
    await marking
    expect(document.querySelector('link')?.getAttribute('href')).toBe('/a.png')
  })

  it('leaves the page alone when nothing can be rendered', async () => {
    const { document } = parseHTML(
      '<html><head><link rel="icon" href="/a.png"></head></html>',
    )
    const marker = new FaviconMarker({
      document: document as unknown as Document,
      pageUrl: () => PAGE,
      render: async () => null,
      MutationObserver: ManualObserver as unknown as typeof MutationObserver,
    })
    await marker.mark()
    expect(document.querySelector('link')?.getAttribute('href')).toBe('/a.png')
    marker.unmark()
  })

  it('does not touch document.title', async () => {
    const { document, marker } = setup('<title>Cart</title>')
    await marker.mark()
    expect(document.title).toBe('Cart')
    marker.unmark()
    expect(document.title).toBe('Cart')
  })
})
