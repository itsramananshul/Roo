import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHTML } from 'linkedom'
import { noteUserAsked } from './challenge-handoff'
import { crawl } from './crawl'
import {
  detailPairsInPage,
  type FieldCandidate,
  inferSchemaInPage,
  type PaginationInfo,
  paginationInPage,
  type SchemaInference,
} from './crawl-page'
import {
  dedupeRows,
  detectLoginWall,
  mapDetailFields,
  mapFields,
  parseRobots,
  parseSitemap,
  parseTarget,
  robotsAllows,
  robotsFromResponse,
} from './crawl-plan'
import { extractInPage } from './extract-page'
import {
  createFakeBrowser,
  type FakePage,
  type FakeSite,
} from './fake-browser.test-support'
import { executeTool } from './framework'

// ---------------------------------------------------------------------------
// Fixtures

const NAV = `<nav><ul>
  <li class="nav-item"><a href="/">Home</a></li>
  <li class="nav-item"><a href="/products">Shop</a></li>
  <li class="nav-item"><a href="/help">Help</a></li>
  <li class="nav-item"><a href="/cart">Cart</a></li>
</ul></nav>`

function product(
  id: number,
  name: string,
  price: string,
  rating: string,
): string {
  return `<div class="card product">
    <h3 class="title"><a href="/p/${id}">${name}</a></h3>
    <span class="price">${price}</span>
    <span class="rating" aria-label="Rated ${rating} out of 5">${rating}</span>
  </div>`
}

function productPage(items: string[], next?: string): string {
  return `<!doctype html><html><head><title>Products</title></head><body>${NAV}
  <main id="results">${items.join('\n')}</main>
  <div class="pagination">${next ? `<a class="next" href="${next}">Next</a>` : '<span class="next disabled">Next</span>'}</div>
  </body></html>`
}

const SHOP: FakeSite = {
  'https://shop.test/robots.txt': {
    body: 'User-agent: *\nDisallow: /admin\n',
    contentType: 'text/plain',
  },
  'https://shop.test/products?page=1': productPage(
    [
      product(1, 'Blue Kettle', '$24.99', '4.5'),
      product(2, 'Red Toaster', '$39.00', '3.9'),
      product(3, 'Green Mixer', '$89.50', '4.8'),
    ],
    '/products?page=2',
  ),
  'https://shop.test/products?page=2': productPage(
    [
      product(3, 'Green Mixer', '$89.50', '4.8'),
      product(4, 'Steel Pan', '$19.00', '4.1'),
      product(5, 'Oak Board', '$12.00', '4.0'),
    ],
    '/products?page=3&utm_source=nav',
  ),
  'https://shop.test/products?page=3': productPage([
    product(6, 'Glass Jar', '$5.50', '3.2'),
    product(7, 'Tea Towel', '$7.00', '4.4'),
    product(8, 'Copper Pot', '$120.00', '4.9'),
  ]),
}

function story(index: number): string {
  return `<article class="story"><h2 class="headline"><a href="/news/${index}">Story ${index}</a></h2><time class="date" datetime="2026-11-0${(index % 9) + 1}">Nov ${(index % 9) + 1}, 2026</time><p class="summary">Summary of story number ${index} with some words.</p></article>`
}

const FEED: FakeSite = {
  'https://feed.test/robots.txt': { status: 404, body: 'not found' },
  'https://feed.test/news': `<html><body><section id="feed">${[1, 2, 3].map(story).join('')}</section><button id="more">Load more</button></body></html>`,
}

/** The feed's "Load more" appends three stories per click and disappears at nine. */
const FEED_HOOKS = {
  'https://feed.test/news': (page: FakePage) => {
    const doc = page.document
    const button = doc.querySelector('#more') as Element
    button.addEventListener('click', () => {
      const feed = doc.querySelector('#feed') as Element
      const count = feed.querySelectorAll('article').length
      for (let index = count + 1; index <= count + 3; index++) {
        feed.insertAdjacentHTML('beforeend', story(index))
      }
      if (feed.querySelectorAll('article').length >= 9) button.remove()
    })
  },
}

function bookDetail(
  id: number,
  title: string,
  price: string,
  isbn: string,
): string {
  return `<html><head><title>${title} | Books</title>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: title,
    description: `The book ${title}, described.`,
    offers: {
      '@type': 'Offer',
      price: price.replace('£', ''),
      priceCurrency: 'GBP',
    },
  })}</script></head>
  <body><h1>${title}</h1><dl><dt>ISBN</dt><dd>${isbn}</dd><dt>Pages</dt><dd>${100 + id}</dd></dl></body></html>`
}

const BOOKS: FakeSite = {
  'https://books.test/robots.txt': {
    body: 'User-agent: *\nAllow: /\n',
    contentType: 'text/plain',
  },
  'https://books.test/catalogue/': `<html><body><ol class="row">
    ${[1, 2, 3]
      .map(
        (id) =>
          `<li class="col"><article class="product_pod"><h3><a href="/catalogue/book-${id}.html" title="Book ${id}">Book ${id}</a></h3><p class="price_color">£1${id}.00</p></article></li>`,
      )
      .join('')}
  </ol></body></html>`,
  'https://books.test/catalogue/book-1.html': bookDetail(
    1,
    'Book 1',
    '£11.00',
    '978-0-00-000001-1',
  ),
  'https://books.test/catalogue/book-2.html': bookDetail(
    2,
    'Book 2',
    '£12.00',
    '978-0-00-000002-2',
  ),
  'https://books.test/catalogue/book-3.html': bookDetail(
    3,
    'Book 3',
    '£13.00',
    '978-0-00-000003-3',
  ),
}

const ROBOTS_SITE: FakeSite = {
  'https://blocked.test/robots.txt': {
    body: 'User-agent: *\nDisallow: /private/\nDisallow: /catalog?page=2\nCrawl-delay: 0\n',
    contentType: 'text/plain',
  },
  'https://blocked.test/private/list': productPage([
    product(1, 'Secret', '$1', '1'),
  ]),
  'https://blocked.test/catalog?page=1': productPage(
    [
      product(1, 'A', '$1.00', '4.0'),
      product(2, 'B', '$2.00', '4.1'),
      product(3, 'C', '$3.00', '4.2'),
    ],
    '/catalog?page=2',
  ),
  'https://blocked.test/catalog?page=2': productPage([
    product(4, 'D', '$4.00', '4.3'),
  ]),
}

const CAPTCHA_PAGE = `<html><head><title>Just a moment...</title></head><body><div id="challenge-form"><p>Verify you are human by completing the action below.</p></div></body></html>`

function wallSite(page2: string): FakeSite {
  return {
    'https://wall.test/robots.txt': { status: 404, body: '' },
    'https://wall.test/list?page=1': productPage(
      [
        product(1, 'One', '$1.00', '4.0'),
        product(2, 'Two', '$2.00', '4.0'),
        product(3, 'Three', '$3.00', '4.0'),
      ],
      '/list?page=2',
    ),
    'https://wall.test/list?page=2': page2,
    'https://wall.test/login': `<html><head><title>Sign in</title></head><body><form><input name="user"><input type="password" name="pw"></form></body></html>`,
  }
}

const DOCS: FakeSite = {
  'https://docs.test/robots.txt': {
    body: 'User-agent: *\nDisallow:\nSitemap: https://docs.test/sitemap.xml\n',
    contentType: 'text/plain',
  },
  'https://docs.test/sitemap.xml': `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://docs.test/guide/install</loc></url>
    <url><loc>https://docs.test/guide/config?a=1&amp;b=2</loc></url>
    <url><loc>https://docs.test/blog/news</loc></url>
  </urlset>`,
  'https://docs.test/guide/': '<html><body><h1>Guide</h1></body></html>',
  'https://docs.test/guide/install':
    '<html><head><meta name="description" content="How to install."></head><body><h1>Install</h1></body></html>',
  'https://docs.test/guide/config?a=1&b=2':
    '<html><head><meta name="description" content="How to configure."></head><body><h1>Configure</h1></body></html>',
}

// ---------------------------------------------------------------------------
// Pure helpers

function inPage<T>(html: string, url: string, expression: string): T {
  const { document, window } = parseHTML(html)
  const run = new Function(
    'document',
    'window',
    'location',
    `return ${expression}`,
  ) as (...args: unknown[]) => T
  return run(document, window, { href: url })
}

describe('crawl planning helpers', () => {
  it('reads field names from a target description', () => {
    expect(parseTarget('every product: name, price, rating, url')).toEqual([
      'name',
      'price',
      'rating',
      'url',
    ])
    expect(parseTarget('title, author and date')).toEqual([
      'title',
      'author',
      'date',
    ])
    expect(parseTarget('all the products')).toEqual([])
  })

  it('follows RFC 9309: longest match wins, Allow wins ties, wildcards and $ anchors', () => {
    const policy = parseRobots(
      'User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /shop/\nAllow: /shop/public\nDisallow: /*.pdf$\nCrawl-delay: 2\nSitemap: https://x.test/sm.xml\n',
    )
    expect(robotsAllows(policy, 'https://x.test/')).toBe(true)
    expect(robotsAllows(policy, 'https://x.test/shop/cart')).toBe(false)
    expect(robotsAllows(policy, 'https://x.test/shop/public/1')).toBe(true)
    expect(robotsAllows(policy, 'https://x.test/a/file.pdf')).toBe(false)
    expect(robotsAllows(policy, 'https://x.test/a/file.pdf?x=1')).toBe(true)
    expect(policy.crawlDelaySeconds).toBe(2)
    expect(policy.sitemaps).toEqual(['https://x.test/sm.xml'])
    expect(robotsFromResponse(404, '').rules).toEqual([])
    expect(robotsFromResponse(503, '').disallowAll).toBe(true)
  })

  it('matches robots.txt patterns with many stars quickly', () => {
    const allows = (pattern: string, path: string) =>
      robotsAllows(
        parseRobots(`User-agent: *\nDisallow: ${pattern}`),
        `https://x.test${path}`,
      )
    const started = performance.now()
    expect(allows(`/${'a*'.repeat(7)}b$`, `/${'a'.repeat(60)}`)).toBe(true)
    expect(performance.now() - started).toBeLessThan(100)
    expect(allows('/a*b*c$', '/a-b-b-c')).toBe(false)
    expect(allows('/a*b*c$', '/a-c-b')).toBe(true)
    expect(allows('/a*ab$', '/ab')).toBe(true)
    expect(allows('/x$', '/x/y')).toBe(true)
    expect(allows('/x*', '/x/y')).toBe(false)
    expect(allows('*/print$', '/a/print')).toBe(false)
  })

  it('matches robots.txt rules whose path has accents', () => {
    const policy = parseRobots('User-agent: *\nDisallow: /privé/')
    expect(robotsAllows(policy, 'https://x.test/privé/a')).toBe(false)
    expect(robotsAllows(policy, 'https://x.test/public/a')).toBe(true)
    const emoji = parseRobots('User-agent: *\nDisallow: /😀/')
    expect(robotsAllows(emoji, 'https://x.test/😀/a')).toBe(false)
  })

  it('parses sitemaps and sitemap indexes', () => {
    expect(
      parseSitemap(
        '<sitemapindex><sitemap><loc>https://a/s1.xml</loc></sitemap></sitemapindex>',
      ),
    ).toEqual({
      urls: [],
      sitemaps: ['https://a/s1.xml'],
    })
    expect(
      parseSitemap(
        '<urlset><url><loc> https://a/x?a=1&amp;b=2 </loc></url></urlset>',
      ).urls,
    ).toEqual(['https://a/x?a=1&b=2'])
  })

  it('detects sign-in walls conservatively', () => {
    const base = {
      requestedUrl: 'https://a.test/list',
      title: 'List',
      password: false,
      itemCount: 0,
    }
    expect(
      detectLoginWall({ ...base, url: 'https://a.test/login?next=/list' }),
    ).toContain('sign-in page')
    expect(
      detectLoginWall({ ...base, url: 'https://a.test/list', password: true }),
    ).toContain('sign-in form')
    expect(
      detectLoginWall({
        ...base,
        url: 'https://a.test/list',
        password: true,
        itemCount: 5,
      }),
    ).toBeUndefined()
    expect(
      detectLoginWall({ ...base, url: 'https://a.test/list' }),
    ).toBeUndefined()
  })

  it('takes a page asked for by its own address for no sign-in redirect', () => {
    const wall = (requestedUrl: string, url: string) =>
      detectLoginWall({
        requestedUrl,
        url,
        title: 'Docs',
        password: false,
        itemCount: 1,
      })
    const page = 'https://a.test/docs/auth/overview'
    expect(wall(page, page)).toBeUndefined()
    expect(wall(page, 'https://a.test/en/docs/auth/overview/')).toBeUndefined()
    expect(wall(page, 'https://a.test/login')).toContain('(/login)')
    expect(wall(page, 'https://a.test/auth/login')).toContain('(/auth/login)')
  })

  it('dedupes by item URL ignoring tracking parameters, then by values', () => {
    const rows = dedupeRows([
      {
        values: { name: 'A' },
        source: 's',
        url: 'https://a.test/p/1?utm_source=x',
      },
      { values: { name: 'A again' }, source: 's', url: 'https://a.test/p/1' },
      { values: { name: 'B' }, source: 's' },
      { values: { name: 'B' }, source: 's2' },
    ])
    expect(rows.map((row) => row.values.name)).toEqual(['A', 'B'])
  })

  it('maps detail fields from JSON-LD, meta and label pairs', () => {
    const pairs = inPage<Parameters<typeof mapDetailFields>[1]>(
      String(BOOKS['https://books.test/catalogue/book-2.html']),
      'https://books.test/catalogue/book-2.html',
      `(${detailPairsInPage.toString()})({ maxCellChars: 500 })`,
    )
    expect(
      mapDetailFields(
        ['title', 'price', 'description', 'isbn', 'pages', 'url'],
        pairs,
      ),
    ).toEqual({
      title: 'Book 2',
      price: '12.00',
      description: 'The book Book 2, described.',
      isbn: '978-0-00-000002-2',
      pages: '102',
      url: 'https://books.test/catalogue/book-2.html',
    })
  })
})

describe('detail pages with company details on every page', () => {
  const company =
    '<script type="application/ld+json">{"@type":"Organization","name":"Acme Inc","description":"We sell stuff","telephone":"555-0100"}</script>'
  const detail = (head: string, fields: string[]) =>
    mapDetailFields(
      fields,
      inPage<Parameters<typeof mapDetailFields>[1]>(
        `<html><head>${company}${head}</head><body><h1>Heading</h1></body></html>`,
        'https://o.test/1',
        `(${detailPairsInPage.toString()})({ maxCellChars: 1000 })`,
      ),
    )

  it("takes the page's own title and description from meta tags", () => {
    expect(
      detail(
        '<meta property="og:title" content="Post one"><meta name="description" content="About one">',
        ['title', 'description', 'telephone'],
      ),
    ).toEqual({
      title: 'Post one',
      description: 'About one',
      telephone: '555-0100',
    })
  })

  it('takes them from a later script about the page', () => {
    expect(
      detail(
        '<script type="application/ld+json">{"@type":"Product","name":"Kettle","description":"A kettle"}</script>',
        ['title', 'description'],
      ),
    ).toEqual({ title: 'Kettle', description: 'A kettle' })
  })
})

describe('schema inference and pagination (in-page, serialized)', () => {
  const html = String(SHOP['https://shop.test/products?page=1'])
  const url = 'https://shop.test/products?page=1'

  it('reuses extract auto-detection and maps requested names to columns', () => {
    const inference = inPage<SchemaInference>(
      html,
      url,
      `(${inferSchemaInPage.toString()})((${extractInPage.toString()}), { sampleSize: 20, maxCellChars: 500 })`,
    )
    expect(inference.itemSelector).toBe('#results > div.card.product')
    expect(inference.itemCount).toBe(3)
    const mapping = mapFields(
      ['name', 'price', 'rating', 'url'],
      inference.candidates as FieldCandidate[],
    )
    const byField = Object.fromEntries(
      mapping.map((entry) => [entry.field, entry]),
    )
    expect(byField.name).toMatchObject({
      selector: ':scope > h3.title > a',
      sample: 'Blue Kettle',
    })
    expect(byField.price).toMatchObject({
      selector: ':scope > span.price',
      sample: '$24.99',
    })
    expect(byField.rating?.selector).toBe(':scope > span.rating')
    expect(byField.url).toMatchObject({
      selector: ':scope > h3.title > a',
      attr: 'href',
    })
    for (const entry of mapping) expect(entry.confidence).toBeGreaterThan(0.25)
  })

  it('finds next links, numbered pages and load-more buttons', () => {
    expect(
      inPage<PaginationInfo>(
        html,
        url,
        `(${paginationInPage.toString()})({ collectLinks: false })`,
      ),
    ).toEqual({
      next: 'https://shop.test/products?page=2',
      numbered: [],
    })
    const numbered = `<html><body><nav class="pagination"><a href="?page=1">1</a><a href="?page=2">2</a><a href="?page=3">3</a></nav><button>Show more</button></body></html>`
    expect(
      inPage<PaginationInfo>(
        numbered,
        'https://n.test/list',
        `(${paginationInPage.toString()})({ collectLinks: false })`,
      ),
    ).toEqual({
      numbered: [
        'https://n.test/list?page=1',
        'https://n.test/list?page=2',
        'https://n.test/list?page=3',
      ],
      loadMore: 'Show more',
    })
  })
})

// ---------------------------------------------------------------------------
// Tool runs against the fake browser

describe('crawl tool', () => {
  let dir: string
  const previous = process.env.ROO_DIR
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'crawl-test-'))
    process.env.ROO_DIR = dir
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })

  type Structured = {
    stopReason: string
    items: number
    columns: string[]
    fillRate: Record<string, number>
    mapping: Array<{ field: string; selector?: string }>
    pagination: string[]
    paths: string[]
    statePath: string
    robotsBlocked: number
    failures: unknown[]
    pagesVisited: number
  }
  const textOf = (result: Awaited<ReturnType<typeof executeTool>>) =>
    result.content[0]?.type === 'text' ? result.content[0].text : ''

  it('paginates next links, dedupes, writes JSON/CSV/XLSX and closes its grouped tabs', async () => {
    const browser = createFakeBrowser(SHOP)
    const result = await executeTool(
      crawl,
      {
        url: 'https://shop.test/products?page=1',
        target: 'every product: name, price, rating, url',
      },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    expect(data.items).toBe(8)
    expect(data.columns).toEqual(['name', 'price', 'rating', 'url'])
    expect(data.fillRate).toEqual({ name: 1, price: 1, rating: 1, url: 1 })
    expect(data.pagination).toContain('next link')
    expect(browser.visits).toEqual([
      'https://shop.test/robots.txt',
      'https://shop.test/products?page=1',
      'https://shop.test/products?page=2',
      'https://shop.test/products?page=3',
    ])
    expect(browser.pages.size).toBe(0)
    expect(
      browser.cdpCalls.some((call) => call.method === 'Browser.createTabGroup'),
    ).toBe(true)
    const json = JSON.parse(
      readFileSync(
        data.paths.find((path) => path.endsWith('.json')) as string,
        'utf-8',
      ),
    )
    expect(json[0]).toEqual({
      name: 'Blue Kettle',
      price: '$24.99',
      rating: '4.5',
      url: 'https://shop.test/p/1',
      source_page: 'https://shop.test/products?page=1',
    })
    expect(json.map((row: { name: string }) => row.name)).toEqual([
      'Blue Kettle',
      'Red Toaster',
      'Green Mixer',
      'Steel Pan',
      'Oak Board',
      'Glass Jar',
      'Tea Towel',
      'Copper Pot',
    ])
    const csv = readFileSync(
      data.paths.find((path) => path.endsWith('.csv')) as string,
      'utf-8',
    )
    expect(csv.split('\r\n')[0]).toBe('name,price,rating,url,source_page')
    expect(data.paths.some((path) => path.endsWith('.xlsx'))).toBe(true)
    expect(existsSync(data.statePath)).toBe(true)
    const text = textOf(result)
    expect(text).toContain(
      'Inferred schema: itemSelector #results > div.card.product',
    )
    expect(text).toContain(
      'Fill rate: name 100%, price 100%, rating 100%, url 100%',
    )
    expect(text).toContain('Sample (5 of 8 rows)')
    expect(text).toContain(
      'Column "price" was left as text in the workbook, because',
    )
  })

  it('says that a repeated header keeps the prices from being numbers', async () => {
    const card = (name: string, price: string) =>
      `<li class="card"><h3>${name}</h3><b class="price">${price}</b></li>`
    const url = 'https://list.test/prices'
    const browser = createFakeBrowser({
      [url]: `<ul>${card('Kettle', '10.50')}${card('Pan', '20.75')}${card('name', 'price')}${card('Mug', '7.25')}</ul>`,
    })
    const result = await executeTool(
      crawl,
      {
        url,
        itemSelector: 'li.card',
        selectors: {
          name: { selector: 'h3' },
          price: { selector: 'b.price' },
        },
        formats: ['xlsx'],
      },
      { session: browser.session },
    )
    expect(textOf(result)).toContain('Column "price" was left as text')
  })

  it('stops at maxPages and resumes from the saved state', async () => {
    const browser = createFakeBrowser(SHOP)
    const args = {
      url: 'https://shop.test/products?page=1',
      fields: ['name', 'price'],
      maxPages: 1,
    }
    const first = await executeTool(crawl, args, { session: browser.session })
    const one = first.structuredContent as Structured
    expect(one.stopReason).toBe('maxPages')
    expect(one.items).toBe(3)
    const second = await executeTool(
      crawl,
      { ...args, maxPages: 5, resume: true },
      { session: browser.session },
    )
    const two = second.structuredContent as Structured
    expect(two.stopReason).toBe('complete')
    expect(two.items).toBe(8)
    expect(two.pagesVisited).toBe(2)
    expect(browser.pages.size).toBe(0)
  })

  it('hands back before the client call budget runs out and resumes from the saved state', async () => {
    const browser = createFakeBrowser(SHOP)
    // Each page load takes a while, as on a real site.
    const slowSession = new Proxy(browser.session, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (key !== 'nav') return value
        return (page: number) => {
          const nav = (target as typeof browser.session).nav(page)
          return new Proxy(nav, {
            get(navTarget, navKey, navReceiver) {
              const fn = Reflect.get(navTarget, navKey, navReceiver)
              if (navKey !== 'goto') return fn
              return async (...goto: unknown[]) => {
                await new Promise((resolve) => setTimeout(resolve, 150))
                return (fn as (...a: unknown[]) => unknown).apply(
                  navTarget,
                  goto,
                )
              }
            },
          })
        }
      },
    })
    const args = {
      url: 'https://shop.test/products?page=1',
      fields: ['name', 'price'],
      concurrency: 1,
    }
    const first = await executeTool(crawl, args, {
      session: slowSession,
      callBudgetMs: 500,
    })
    const one = first.structuredContent as Structured
    expect(one.stopReason).toBe('budget')
    expect(one.pagesVisited).toBeGreaterThanOrEqual(1)
    expect(one.items).toBeLessThan(8)
    expect(textOf(first)).toContain('resume=true')
    expect(browser.pages.size).toBe(0)

    const second = await executeTool(
      crawl,
      { ...args, resume: true },
      { session: browser.session },
    )
    const two = second.structuredContent as Structured
    expect(two.stopReason).toBe('complete')
    expect(two.items).toBe(8)
  })

  it('without a call budget, a slow crawl runs to the end in one call', async () => {
    const browser = createFakeBrowser(SHOP)
    const result = await executeTool(
      crawl,
      { url: 'https://shop.test/products?page=1', fields: ['name', 'price'] },
      { session: browser.session },
    )
    expect((result.structuredContent as Structured).stopReason).toBe('complete')
  })

  it('keeps hash routes in start, item and detail addresses', async () => {
    const detail = (id: number) =>
      `<html><head><title>Product ${id}</title><meta name="description" content="Details of product ${id}"></head><body><h1>Product ${id}</h1></body></html>`
    const site: FakeSite = {
      'https://h.test/robots.txt': { status: 404, body: '' },
      'https://h.test/#/shop': `<html><body><main id="results">${[1, 2, 3, 4]
        .map(
          (id) =>
            `<div class="card product"><h3 class="title"><a href="#/product/${id}">Product ${id}</a></h3><span class="price">$${id}.00</span></div>`,
        )
        .join('')}</main></body></html>`,
    }
    for (let id = 1; id <= 4; id++)
      site[`https://h.test/#/product/${id}`] = detail(id)
    const browser = createFakeBrowser(site)
    const result = await executeTool(
      crawl,
      {
        url: 'https://h.test/#/shop',
        mode: 'list+detail',
        target: 'products: name, price, url, description',
      },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured & {
      startUrl: string
      failures: Array<{ url: string; error: string }>
    }
    expect(data.startUrl).toBe('https://h.test/#/shop')
    expect(data.items).toBe(4)
    expect(data.failures).toEqual([])
    const names = browser.visits.filter((url) => url.includes('#/'))
    expect(names).toEqual([
      'https://h.test/#/shop',
      'https://h.test/#/product/1',
      'https://h.test/#/product/2',
      'https://h.test/#/product/3',
      'https://h.test/#/product/4',
    ])
    const json = JSON.parse(
      readFileSync(
        data.paths.find((path) => path.endsWith('.json')) as string,
        'utf-8',
      ),
    ) as Array<Record<string, string>>
    expect(json.map((row) => row.url)).toEqual([
      'https://h.test/#/product/1',
      'https://h.test/#/product/2',
      'https://h.test/#/product/3',
      'https://h.test/#/product/4',
    ])
    expect(json[0]?.description).toBe('Details of product 1')
    expect(json[0]?.source_page).toBe('https://h.test/#/shop')
  })

  it('reports failed pages instead of saving the browser error page', async () => {
    const errorPage =
      "<html><head><title>This site can't be reached</title></head><body><h1>This site can't be reached</h1></body></html>"
    const list = createFakeBrowser({
      'https://dead.test/robots.txt': { status: 404, body: '' },
      'https://dead.test/list': `<main id="results"><div class="card product"><h3 class="title"><a href="/p/1">Kettle</a></h3><span class="price">$10.00</span></div><div class="card product"><h3 class="title"><a href="/p/2">Toaster</a></h3><span class="price">$20.00</span></div><div class="card product"><h3 class="title"><a href="/p/3">Mixer</a></h3><span class="price">$30.00</span></div></main>`,
      'https://dead.test/p/1': {
        redirect: 'http://127.0.0.1:1/',
        body: '',
      },
      'http://127.0.0.1:1/': {
        failed: 'net::ERR_CONNECTION_REFUSED',
        body: errorPage,
      },
      'https://dead.test/p/2':
        '<html><head><title>Toaster detail</title></head><body><h1>Toaster</h1></body></html>',
      'https://dead.test/p/3':
        '<html><head><title>Mixer detail</title></head><body><h1>Mixer</h1></body></html>',
    })
    const listed = await executeTool(
      crawl,
      {
        url: 'https://dead.test/list',
        mode: 'list+detail',
        target: 'products: name, price, url',
        detailFields: ['title'],
      },
      { session: list.session },
    )
    const listData = listed.structuredContent as Structured
    expect(listData.items).toBe(3)
    expect(listData.failures).toEqual([
      {
        url: 'https://dead.test/p/1',
        error: expect.stringContaining('net::ERR_CONNECTION_REFUSED'),
      },
    ])
    const listJson = readFileSync(
      listData.paths.find((path) => path.endsWith('.json')) as string,
      'utf-8',
    )
    expect(listJson).not.toContain("This site can't be reached")
    expect(listJson).toContain('Kettle')
    expect(listJson).toContain('"title": "Toaster"')

    const sitemap = createFakeBrowser({
      'https://sm.test/robots.txt': { status: 404, body: '' },
      'https://sm.test/sitemap.xml': `<urlset><url><loc>https://sm.test/good</loc></url><url><loc>https://sm.test/bad</loc></url></urlset>`,
      'https://sm.test/good':
        '<html><head><title>Good page</title><meta name="description" content="A good page."></head><body><h1>Good page</h1></body></html>',
      'https://sm.test/bad': {
        failed: 'net::ERR_CONNECTION_REFUSED',
        body: errorPage,
      },
    })
    const mapped = await executeTool(
      crawl,
      { url: 'https://sm.test/', mode: 'sitemap' },
      { session: sitemap.session },
    )
    const mapData = mapped.structuredContent as Structured
    expect(mapData.items).toBe(1)
    expect(mapData.failures).toEqual([
      {
        url: 'https://sm.test/bad',
        error: expect.stringContaining('net::ERR_CONNECTION_REFUSED'),
      },
    ])
    const mapJson = readFileSync(
      mapData.paths.find((path) => path.endsWith('.json')) as string,
      'utf-8',
    )
    expect(mapJson).not.toContain('chrome-error')
    expect(mapJson).not.toContain("This site can't be reached")

    const down = createFakeBrowser({
      'https://down.test/robots.txt': { status: 404, body: '' },
      'https://down.test/': {
        failed: 'net::ERR_CONNECTION_REFUSED',
        body: errorPage,
      },
    })
    const unreachable = await executeTool(
      crawl,
      { url: 'https://down.test/' },
      { session: down.session },
    )
    expect(textOf(unreachable)).not.toContain('no repeating records')
    expect(textOf(unreachable)).toContain('net::ERR_CONNECTION_REFUSED')
    expect((unreachable.structuredContent as Structured).failures).toEqual([
      {
        url: 'https://down.test/',
        error: expect.stringContaining('net::ERR_CONNECTION_REFUSED'),
      },
    ])
  })

  it('reports a page whose server has not answered instead of reading it', async () => {
    const browser = createFakeBrowser({
      'https://slow.test/robots.txt': { status: 404, body: '' },
      'https://slow.test/': '<html><body>not shown yet</body></html>',
    })
    const slow = new Proxy(browser.session, {
      get(target, key, receiver) {
        if (key !== 'nav') return Reflect.get(target, key, receiver)
        return (page: number) => {
          const nav = (target as typeof browser.session).nav(page)
          return {
            ...nav,
            goto: async (url: string, options?: unknown) =>
              url === 'https://slow.test/'
                ? {
                    complete: false,
                    readyState: 'waiting for the server to respond',
                    url,
                    awaitingResponse: true,
                  }
                : nav.goto(url, options as never),
          }
        }
      },
    }) as typeof browser.session
    const result = await executeTool(
      crawl,
      { url: 'https://slow.test/' },
      { session: slow },
    )
    expect((result.structuredContent as Structured).failures).toEqual([
      {
        url: 'https://slow.test/',
        error: expect.stringContaining('did not finish loading'),
      },
    ])
  })

  it('ignores "See more" and "View more" controls inside each item', async () => {
    const card = (id: number, extra = '') =>
      `<div class="card product"><h3 class="title"><a href="/product/${id}">Item ${id}</a></h3><span class="price">$${id}.00</span>${extra}</div>`
    const url = 'https://more.test/list'
    const more = createFakeBrowser(
      {
        [url]: `<html><body><main id="results">${[1, 2, 3].map((id) => card(id, '<button>See more</button>')).join('')}</main><button id="more">Load more</button></body></html>`,
      },
      {
        [url]: (page: FakePage) => {
          const doc = page.document
          const button = doc.querySelector('#more') as Element
          const results = doc.querySelector('#results') as Element
          button.addEventListener('click', () => {
            const current = results.querySelectorAll('.card.product').length
            for (let id = current + 1; id <= current + 3; id++)
              results.insertAdjacentHTML(
                'beforeend',
                card(id, '<button>See more</button>'),
              )
            if (results.querySelectorAll('.card.product').length >= 9)
              button.remove()
          })
        },
      },
    )
    const grew = await executeTool(
      crawl,
      { url, target: 'products: name, price, url' },
      { session: more.session },
    )
    const grown = grew.structuredContent as Structured
    expect(grown.items).toBe(9)
    expect(grown.stopReason).toBe('complete')

    const links = createFakeBrowser({
      'https://more.test/robots.txt': { status: 404, body: '' },
      'https://more.test/links': `<main id="results">${[1, 2, 3, 4]
        .map((id) => card(id, '<a href="/p/1">View more</a>'))
        .join('')}</main>`,
      'https://more.test/p/1': `<main id="results">${[1, 2, 3]
        .map((id) => card(10 + id))
        .join('')}</main>`,
    })
    const listed = await executeTool(
      crawl,
      {
        url: 'https://more.test/links',
        target: 'products: name, price, url',
      },
      { session: links.session },
    )
    const data = listed.structuredContent as Structured
    expect(data.items).toBe(4)
    expect(links.visits).not.toContain('https://more.test/p/1')
  })

  it('continues a long "Load more" list on resume', async () => {
    const card = (id: number) =>
      `<div class="card product"><h3 class="title"><a href="/p/${id}">Item ${id}</a></h3><span class="price">$${id}.00</span></div>`
    const url = 'https://resume.test/list'
    const browser = createFakeBrowser(
      {
        [url]: `<html><body><main id="results">${[1, 2, 3].map(card).join('')}</main><button id="more">Load more</button></body></html>`,
      },
      {
        [url]: (page: FakePage) => {
          const doc = page.document
          const button = doc.querySelector('#more') as Element
          const results = doc.querySelector('#results') as Element
          button.addEventListener('click', () => {
            const current = results.querySelectorAll('.card.product').length
            if (current >= 30) return
            for (let id = current + 1; id <= Math.min(current + 3, 30); id++)
              results.insertAdjacentHTML('beforeend', card(id))
            if (results.querySelectorAll('.card.product').length >= 30)
              button.remove()
          })
        },
      },
    )
    const args = {
      url,
      target: 'products: name, price, url',
      maxPages: 5,
    }
    const first = await executeTool(crawl, args, { session: browser.session })
    const one = first.structuredContent as Structured
    expect(one.items).toBe(15)
    expect(one.stopReason).toBe('maxPages')
    const second = await executeTool(
      crawl,
      { ...args, resume: true },
      { session: browser.session },
    )
    const two = second.structuredContent as Structured
    expect(two.items).toBe(27)
    expect(two.stopReason).toBe('maxPages')
    const third = await executeTool(
      crawl,
      { ...args, resume: true },
      { session: browser.session },
    )
    const three = third.structuredContent as Structured
    expect(three.items).toBe(30)
    expect(three.stopReason).toBe('complete')
  })

  it('reports maxItems when a page or growing list is cut short', async () => {
    const card = (id: number) =>
      `<div class="card product"><h3 class="title"><a href="/p/${id}">Item ${id}</a></h3><span class="price">$${id}.00</span></div>`
    const cards = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => card(from + index))
    const staticBrowser = createFakeBrowser({
      'https://cut.test/robots.txt': { status: 404, body: '' },
      'https://cut.test/list': `<main id="results">${cards(1, 30).join('')}</main>`,
    })
    const cut = await executeTool(
      crawl,
      {
        url: 'https://cut.test/list',
        target: 'products: name, price',
        maxItems: 10,
      },
      { session: staticBrowser.session },
    )
    const cutData = cut.structuredContent as Structured
    expect(cutData.items).toBe(10)
    expect(cutData.stopReason).toBe('maxItems')
    expect(textOf(cut)).not.toContain('no more pages in scope')

    const url = 'https://grow.test/list'
    const grow = createFakeBrowser(
      {
        [url]: `<html><body><main id="results">${cards(1, 3).join('')}</main><button id="more">Load more</button></body></html>`,
      },
      {
        [url]: (page: FakePage) => {
          const doc = page.document
          const button = doc.querySelector('#more') as Element
          const results = doc.querySelector('#results') as Element
          button.addEventListener('click', () => {
            const current = results.querySelectorAll('.card.product').length
            for (let id = current + 1; id <= current + 3; id++)
              results.insertAdjacentHTML('beforeend', card(id))
          })
        },
      },
    )
    const grown = await executeTool(
      crawl,
      {
        url,
        target: 'products: name, price',
        maxItems: 12,
        maxPages: 20,
      },
      { session: grow.session },
    )
    const grownData = grown.structuredContent as Structured
    expect(grownData.items).toBe(12)
    expect(grownData.stopReason).toBe('maxItems')
  })

  it('bounds and handles a robots.txt that never answers', async () => {
    const browser = createFakeBrowser({
      'https://slowrobots.test/robots.txt': 'User-agent: *\nAllow: /\n',
      'https://slowrobots.test/list': `<main id="results">${[1, 2, 3]
        .map((id) => product(id, `Item ${id}`, `$${id}`, '4'))
        .join('')}</main>`,
    })
    const session = new Proxy(browser.session, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (key !== 'nav') return value
        return (page: number) => {
          const nav = (target as typeof browser.session).nav(page)
          return new Proxy(nav, {
            get(navTarget, navKey, navReceiver) {
              const fn = Reflect.get(navTarget, navKey, navReceiver)
              if (navKey !== 'goto') return fn
              return async (url: string, opts?: { returnAfterMs?: number }) => {
                if (
                  url.endsWith('/robots.txt') &&
                  opts?.returnAfterMs === undefined
                )
                  return new Promise(() => {})
                if (url.endsWith('/robots.txt'))
                  return {
                    complete: false,
                    readyState: 'unknown',
                    url,
                    awaitingResponse: true,
                  }
                return (fn as (...args: unknown[]) => unknown).apply(
                  navTarget,
                  [url, opts],
                )
              }
            },
          })
        }
      },
    })
    const result = await Promise.race([
      executeTool(crawl, { url: 'https://slowrobots.test/list' }, { session }),
      new Promise<'stuck'>((resolve) =>
        setTimeout(() => resolve('stuck'), 500),
      ),
    ])
    expect(result).not.toBe('stuck')
    if (result === 'stuck') return
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('robots')
    expect(textOf(result)).toContain('robots.txt')

    // Whoever ignores robots.txt does not need its answer.
    const ignoring = await executeTool(
      crawl,
      {
        url: 'https://slowrobots.test/list',
        mode: 'sitemap',
        respectRobots: false,
      },
      { session },
    )
    expect((ignoring.structuredContent as Structured).stopReason).not.toBe(
      'robots',
    )
    expect(browser.pages.size).toBe(0)
  })

  it('clicks "Load more" until the list stops growing', async () => {
    const browser = createFakeBrowser(FEED, FEED_HOOKS)
    const result = await executeTool(
      crawl,
      { url: 'https://feed.test/news', target: 'stories: title, date, url' },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    expect(data.items).toBe(9)
    expect(data.pagination).toContain('load more ("Load more")')
    expect(data.fillRate.title).toBe(1)
    expect(data.fillRate.url).toBe(1)
    expect(data.fillRate.date).toBe(1)
  })

  it('loads all of an infinite-scroll page, whose tab must count as shown', async () => {
    const url = 'https://scroll.test/'
    const cards = (from: number) =>
      [0, 1, 2]
        .map((i) => product(from + i, `Item ${from + i}`, `$${from + i}`, '4'))
        .join('')
    const browser = createFakeBrowser(
      { [url]: `<main id="results">${cards(1)}</main>` },
      {
        [url]: (page: FakePage) => {
          const list = page.document.querySelector('#results') as Element
          // Chromium sends no scroll events in a hidden tab.
          Object.defineProperty(page.document.documentElement, 'scrollTop', {
            set: () => {
              if (page.shown && list.children.length < 9)
                list.insertAdjacentHTML(
                  'beforeend',
                  cards(list.children.length + 1),
                )
            },
          })
        },
      },
    )
    const result = await executeTool(
      crawl,
      { url, target: 'products: name, price' },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.items).toBe(9)
    expect(data.pagination).toContain('infinite scroll')
  })

  const quote = (text: string, author: string) =>
    `<div class="quote"><span class="text">${text}</span><small class="author">${author}</small><a href="/author/${author}">(about)</a></div>`

  it('keeps items that only share a link, such as their author', async () => {
    const next =
      '<div class="pagination"><a class="next" href="/2">Next</a></div>'
    const crawled = async (first: string) => {
      const browser = createFakeBrowser({
        'https://q.test/': first,
        'https://q.test/2':
          quote('Four', 'Einstein') +
          quote('Five', 'Einstein') +
          quote('Six', 'Rowling'),
      })
      const result = await executeTool(
        crawl,
        { url: 'https://q.test/', target: 'every quote: text, author' },
        { session: browser.session },
      )
      return (result.structuredContent as Structured).items
    }
    // Shared on the first page already, and only from the second page on.
    expect(
      await crawled(
        quote('One', 'Einstein') +
          quote('Two', 'Einstein') +
          quote('Three', 'Rowling') +
          next,
      ),
    ).toBe(6)
    expect(
      await crawled(
        quote('One', 'Einstein') +
          quote('Two', 'Austen') +
          quote('Three', 'Rowling') +
          next,
      ),
    ).toBe(6)
  })

  it('still counts an item listed twice once', async () => {
    const browser = createFakeBrowser({
      'https://twice.test/': `<main id="results">${[
        product(1, 'Kettle', '$1', '4'),
        product(2, 'Toaster', '$2', '3'),
        product(1, 'Kettle', '$1', '5'),
        product(3, 'Mixer', '$3', '2'),
      ].join('')}</main>`,
    })
    const result = await executeTool(
      crawl,
      { url: 'https://twice.test/', target: 'products: name, price, rating' },
      { session: browser.session },
    )
    expect((result.structuredContent as Structured).items).toBe(3)
  })

  it('list+detail reads each item page and merges detail fields', async () => {
    const browser = createFakeBrowser(BOOKS)
    const result = await executeTool(
      crawl,
      {
        url: 'https://books.test/catalogue/',
        mode: 'list+detail',
        target: 'books: title, price, url, description',
        detailFields: ['isbn'],
      },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    const json = JSON.parse(
      readFileSync(
        data.paths.find((path) => path.endsWith('.json')) as string,
        'utf-8',
      ),
    )
    expect(json).toHaveLength(3)
    expect(json[1]).toMatchObject({
      title: 'Book 2',
      price: '£12.00',
      url: 'https://books.test/catalogue/book-2.html',
      description: 'The book Book 2, described.',
      isbn: '978-0-00-000002-2',
    })
    expect(
      data.mapping.find((entry) => entry.field === 'description')?.selector,
    ).toBeUndefined()
    expect(browser.visits.filter((url) => url.includes('book-'))).toHaveLength(
      3,
    )
    expect(browser.pages.size).toBe(0)
  })

  it('list+detail reports a file link instead of using the page before it', async () => {
    const site = { ...BOOKS }
    site['https://books.test/catalogue/book-2.html'] = {
      body: '',
      download: true,
    }
    const result = await executeTool(
      crawl,
      {
        url: 'https://books.test/catalogue/',
        mode: 'list+detail',
        fields: ['title'],
        detailFields: ['isbn'],
        concurrency: 1,
      },
      { session: createFakeBrowser(site).session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    const json = JSON.parse(
      readFileSync(
        data.paths.find((path) => path.endsWith('.json')) as string,
        'utf-8',
      ),
    )
    expect(json.map((row: { isbn: string }) => row.isbn)).toEqual([
      '978-0-00-000001-1',
      '',
      '978-0-00-000003-3',
    ])
    expect(JSON.stringify(data.failures)).toContain('file download')
  })

  it('obeys robots.txt: refuses a disallowed start and skips disallowed pages', async () => {
    const blocked = await executeTool(
      crawl,
      { url: 'https://blocked.test/private/list' },
      { session: createFakeBrowser(ROBOTS_SITE).session },
    )
    expect((blocked.structuredContent as Structured).stopReason).toBe('robots')
    expect(textOf(blocked)).toContain('robots.txt disallows the start URL')

    const browser = createFakeBrowser(ROBOTS_SITE)
    const partial = await executeTool(
      crawl,
      { url: 'https://blocked.test/catalog?page=1' },
      { session: browser.session },
    )
    const data = partial.structuredContent as Structured
    expect(data.items).toBe(3)
    expect(data.robotsBlocked).toBe(1)
    expect(browser.visits).not.toContain('https://blocked.test/catalog?page=2')

    const ignoring = createFakeBrowser(ROBOTS_SITE)
    const all = await executeTool(
      crawl,
      { url: 'https://blocked.test/catalog?page=1', respectRobots: false },
      { session: ignoring.session },
    )
    expect((all.structuredContent as Structured).items).toBe(4)
    expect(ignoring.visits).not.toContain('https://blocked.test/robots.txt')
  })

  it("obeys each off-origin site's robots.txt when sameOrigin is false", async () => {
    const site: FakeSite = {
      'https://a1.test/robots.txt': {
        body: 'User-agent: *\nAllow: /\n',
        contentType: 'text/plain',
      },
      'https://a1.test/list': `<html><body><article class="product"><a href="https://b1.test/private/2">Item one</a></article></body></html>`,
      'https://b1.test/robots.txt': {
        body: 'User-agent: *\nDisallow: /\n',
        contentType: 'text/plain',
      },
      'https://b1.test/private/2':
        '<html><head><meta name="description" content="Secret."></head><body><h1>Private</h1></body></html>',
    }
    const browser = createFakeBrowser(site)
    const result = await executeTool(
      crawl,
      {
        url: 'https://a1.test/list',
        mode: 'list+detail',
        sameOrigin: false,
        itemSelector: 'article.product',
        selectors: {
          name: { selector: 'a' },
          url: { selector: 'a', attr: 'href' },
        },
        detailFields: ['description'],
      },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(browser.visits).toContain('https://b1.test/robots.txt')
    expect(browser.visits).not.toContain('https://b1.test/private/2')
    expect(data.robotsBlocked).toBeGreaterThanOrEqual(1)
  })

  it('keeps crawling readable pages that only have a captcha widget in a form', async () => {
    const form = `<form><div class="cf-turnstile" data-sitekey="x"></div><input type="hidden" name="cf-turnstile-response" value=""></form>`
    const withForm = (html: string) => html.replace('<main', `${form}<main`)
    const site: FakeSite = {
      'https://widget.test/robots.txt': { status: 404, body: '' },
      'https://widget.test/list?page=1': withForm(
        productPage(
          [
            product(1, 'One', '$1.00', '4.0'),
            product(2, 'Two', '$2.00', '4.0'),
          ],
          '/list?page=2',
        ),
      ),
      'https://widget.test/list?page=2': withForm(
        productPage([product(3, 'Three', '$3.00', '4.0')]),
      ),
    }
    const hook = (page: FakePage) => {
      for (const widget of page.document.querySelectorAll('.cf-turnstile')) {
        widget.getBoundingClientRect = () =>
          ({ width: 304, height: 78 }) as DOMRect
      }
    }
    const browser = createFakeBrowser(site, {
      'https://widget.test/list?page=1': hook,
      'https://widget.test/list?page=2': hook,
    })
    const result = await executeTool(
      crawl,
      {
        url: 'https://widget.test/list?page=1',
        itemSelector: '#results > .card.product',
        fields: ['name', 'price'],
      },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    expect(data.pagesVisited).toBe(2)
    expect(data.items).toBe(3)
  })

  it('stops at a captcha page, reports it, and resumes once it is gone', async () => {
    const browser = createFakeBrowser(wallSite(CAPTCHA_PAGE))
    const args = {
      url: 'https://wall.test/list?page=1',
      fields: ['name', 'price'],
    }
    const result = await executeTool(crawl, args, { session: browser.session })
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('captcha')
    expect(data.items).toBe(3)
    expect(textOf(result)).toContain('Do not try to solve it')
    expect(browser.pages.size).toBe(0)

    const fixed = createFakeBrowser(
      wallSite(productPage([product(4, 'Four', '$4.00', '4.0')])),
    )
    const resumed = await executeTool(
      crawl,
      { ...args, resume: true },
      { session: fixed.session },
    )
    const after = resumed.structuredContent as Structured
    expect(after.stopReason).toBe('complete')
    expect(after.items).toBe(4)
    expect(fixed.visits).not.toContain('https://wall.test/list?page=1')
  })

  it('treats an HTTP 403 challenge page as a captcha wall, not a failed page', async () => {
    const site = wallSite('')
    site['https://wall.test/list?page=2'] = { status: 403, body: CAPTCHA_PAGE }
    const result = await executeTool(
      crawl,
      { url: 'https://wall.test/list?page=1', fields: ['name'] },
      { session: createFakeBrowser(site).session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('captcha')
    expect(data.items).toBe(3)
  })

  it('records a plain HTTP error page as a failure and carries on', async () => {
    const site = wallSite('')
    site['https://wall.test/list?page=2'] = {
      status: 500,
      body: '<html><body><h1>Server error</h1></body></html>',
    }
    const result = await executeTool(
      crawl,
      { url: 'https://wall.test/list?page=1', fields: ['name'] },
      { session: createFakeBrowser(site).session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    expect(data.items).toBe(3)
    expect(JSON.stringify(data.failures)).toContain('HTTP 500')
  })

  it('stops at a sign-in wall', async () => {
    const site = wallSite('')
    site['https://wall.test/list?page=2'] = { body: '', redirect: '/login' }
    const result = await executeTool(
      crawl,
      { url: 'https://wall.test/list?page=1', fields: ['name'], key: 'name' },
      { session: createFakeBrowser(site).session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('login')
    expect(textOf(result)).toContain('sign-in page (/login)')
  })

  it('does not send the agent back to a user who was already asked', async () => {
    const signIn = wallSite('')
    signIn['https://wall.test/list?page=2'] = { body: '', redirect: '/login' }
    for (const site of [signIn, wallSite(CAPTCHA_PAGE)]) {
      const { session } = createFakeBrowser(site)
      const args = { url: 'https://wall.test/list?page=1', fields: ['name'] }
      const run = async () =>
        textOf(
          await executeTool(crawl, { ...args, resume: false }, { session }),
        )
      expect(await run()).toMatch(/ask the user to/i)
      noteUserAsked(session, undefined, 4, ['https://wall.test/'], false)
      const again = await run()
      expect(again).toContain('do not ask again')
      expect(again).not.toMatch(/ask the user to/i)
    }
  })

  describe('when the start page redirects to www', () => {
    const start = 'https://r.test/shop'
    const www = 'https://www.r.test'
    const next = (path: string) =>
      `<div class="pagination"><a class="next" href="${path}">Next</a></div>`
    const cards = (from: number) =>
      [0, 1, 2]
        .map((i) => product(from + i, `Item ${from + i}`, `$${from + i}`, '4'))
        .join('')
    const robots = (body: string) => ({ body, contentType: 'text/plain' })
    const shop: FakeSite = {
      [start]: { body: '', redirect: `${www}/shop` },
      [`${www}/shop`]: `<main id="results">${cards(1)}</main>${next('/shop?page=2')}`,
      [`${www}/shop?page=2`]: `<main id="results">${cards(4)}</main>${next('/shop?page=3')}`,
      [`${www}/shop?page=3`]: `<main id="results">${cards(7)}</main>`,
    }
    const run = async (site: FakeSite, args: Record<string, unknown>) => {
      const browser = createFakeBrowser(site)
      const result = await executeTool(crawl, args, {
        session: browser.session,
      })
      return { browser, data: result.structuredContent as Structured }
    }

    it('follows the next links there, also after a resume', async () => {
      const args = { url: start, target: 'products: name, price' }
      const whole = await run(shop, args)
      expect(whole.data.stopReason).toBe('complete')
      expect(whole.data.items).toBe(9)

      const first = await run(shop, { ...args, maxPages: 1 })
      expect(first.data.items).toBe(3)
      const rest = await run(shop, { ...args, resume: true })
      expect(rest.data.items).toBe(9)
    })

    it('still leaves out other sites', async () => {
      const { browser, data } = await run(
        {
          ...shop,
          [`${www}/shop?page=2`]: `<main id="results">${cards(4)}</main>${next('https://other.test/shop?page=3')}`,
        },
        { url: start, target: 'products: name, price', key: 'name' },
      )
      expect(data.items).toBe(6)
      expect(browser.visits).not.toContain('https://other.test/shop?page=3')
    })

    it('obeys the robots.txt of the site it ended on, also after a resume', async () => {
      const site = {
        ...shop,
        [`${www}/robots.txt`]: robots('User-agent: *\nDisallow: /*page=3'),
      }
      const args = { url: start, fields: ['name', 'price'], concurrency: 1 }
      const { browser, data } = await run(site, args)
      expect(data.items).toBe(6)
      expect(data.robotsBlocked).toBe(1)
      expect(browser.visits).not.toContain(`${www}/shop?page=3`)

      await run(site, { ...args, maxPages: 1 })
      const rest = await run(site, { ...args, resume: true })
      expect(rest.data.items).toBe(6)
      expect(rest.browser.visits).not.toContain(`${www}/shop?page=3`)
    })

    it('says so when the robots.txt there cannot be read', async () => {
      const { browser, data } = await run(
        { ...shop, [`${www}/robots.txt`]: { status: 503, body: '' } },
        { url: start, target: 'products: name, price' },
      )
      expect(data.stopReason).toBe('robots')
      expect(browser.visits).not.toContain(`${www}/shop?page=2`)
    })

    it('uses the sitemap there', async () => {
      const page = (title: string) =>
        `<html><body><h1>${title}</h1></body></html>`
      const { browser, data } = await run(
        {
          'https://r.test/robots.txt': {
            body: '',
            redirect: `${www}/robots.txt`,
          },
          [`${www}/robots.txt`]: robots('User-agent: *\nDisallow:\n'),
          'https://r.test/docs/': { body: '', redirect: `${www}/docs/` },
          [`${www}/docs/`]: page('Docs'),
          [`${www}/sitemap.xml`]: `<urlset><url><loc>${www}/docs/a</loc></url><url><loc>${www}/docs/b</loc></url><url><loc>${www}/blog</loc></url></urlset>`,
          [`${www}/docs/a`]: page('A'),
          [`${www}/docs/b`]: page('B'),
        },
        { url: 'https://r.test/docs/', mode: 'sitemap' },
      )
      expect(data.stopReason).toBe('complete')
      expect(data.items).toBe(2)
      expect(browser.visits).not.toContain(`${www}/blog`)
    })
  })

  it('reads ordinary pages with /auth/ or /login in their address', async () => {
    const page = (title: string) =>
      `<html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`
    const urls = ['start', 'auth/overview', 'cli/login', 'storage'].map(
      (path) => `https://d.test/docs/${path}`,
    )
    const browser = createFakeBrowser({
      'https://d.test/sitemap.xml': `<urlset>${urls.map((url) => `<url><loc>${url}</loc></url>`).join('')}</urlset>`,
      ...Object.fromEntries(urls.map((url) => [url, page(url)])),
    })
    const result = await executeTool(
      crawl,
      { url: 'https://d.test/docs/', mode: 'sitemap' },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.stopReason).toBe('complete')
    expect(data.items).toBe(4)
  })

  it('sitemap mode visits the section from sitemap.xml, one record per page', async () => {
    const browser = createFakeBrowser(DOCS)
    const result = await executeTool(
      crawl,
      {
        url: 'https://docs.test/guide/',
        mode: 'sitemap',
        fields: ['title', 'description'],
      },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.items).toBe(2)
    const json = JSON.parse(
      readFileSync(
        data.paths.find((path) => path.endsWith('.json')) as string,
        'utf-8',
      ),
    )
    expect(
      json.map((row: { title: string; description: string }) => [
        row.title,
        row.description,
      ]),
    ).toEqual([
      ['Install', 'How to install.'],
      ['Configure', 'How to configure.'],
    ])
    expect(browser.visits).not.toContain('https://docs.test/blog/news')
  })

  it('reads past the tenth sitemap file and says when it stops early', async () => {
    const files = Array.from(
      { length: 12 },
      (_, index) => `https://s.test/sitemap-${index + 1}.xml`,
    )
    const site: FakeSite = {
      'https://s.test/robots.txt': {
        body: 'User-agent: *\nAllow: /\nSitemap: https://s.test/sitemap-index.xml\n',
        contentType: 'text/plain',
      },
      'https://s.test/sitemap-index.xml': `<sitemapindex>${files.map((url) => `<sitemap><loc>${url}</loc></sitemap>`).join('')}</sitemapindex>`,
      'https://s.test/blog/': '<html><body><h1>Blog</h1></body></html>',
      'https://s.test/blog/hello':
        '<html><head><meta name="description" content="Hello page."></head><body><h1>Hello</h1></body></html>',
      'https://s.test/other.xml.gz': '',
      ...Object.fromEntries(
        files.map((url, index) => [
          url,
          index === files.length - 1
            ? `<urlset><url><loc>https://s.test/blog/hello</loc></url></urlset>`
            : `<urlset><url><loc>https://s.test/elsewhere/${index}</loc></url></urlset>`,
        ]),
      ),
    }
    const browser = createFakeBrowser(site)
    const result = await executeTool(
      crawl,
      { url: 'https://s.test/blog/', mode: 'sitemap', fields: ['title'] },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(browser.visits).toContain('https://s.test/blog/hello')
    expect(data.items).toBe(1)
    expect(data.pagination.join(' ')).toContain('sitemap (')
  })

  it('says why a sitemap was skipped instead of only that none was found', async () => {
    const browser = createFakeBrowser({
      'https://s.test/robots.txt': {
        body: 'User-agent: *\nAllow: /\nSitemap: https://s.test/sitemap-index.xml\n',
        contentType: 'text/plain',
      },
      'https://s.test/sitemap-index.xml':
        '<sitemapindex><sitemap><loc>https://s.test/sitemap.xml.gz</loc></sitemap></sitemapindex>',
      'https://s.test/blog/': '<html><body><h1>Blog</h1></body></html>',
    })
    const result = await executeTool(
      crawl,
      { url: 'https://s.test/blog/', mode: 'sitemap', fields: ['title'] },
      { session: browser.session },
    )
    const data = result.structuredContent as Structured
    expect(data.pagination.join(' ')).toContain('gzip sitemap')
  })

  it('treats an empty selectors object as no exact schema', async () => {
    const browser = createFakeBrowser(SHOP)
    const result = await executeTool(
      crawl,
      {
        url: 'https://shop.test/products?page=1',
        maxPages: 1,
        fields: ['name', 'price'],
        selectors: {},
      },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const data = result.structuredContent as Structured
    expect(data.columns).toEqual(['name', 'price'])
    expect(data.fillRate).toEqual({ name: 1, price: 1 })

    const expected = await executeTool(
      crawl,
      {
        url: 'https://shop.test/products?page=1',
        maxPages: 1,
        itemSelector: '#results > .card.product',
        fields: ['name', 'price'],
        selectors: {},
      },
      { session: createFakeBrowser(SHOP).session },
    )
    expect(expected.isError).toBeFalsy()
    const exact = expected.structuredContent as Structured
    expect(exact.columns).toEqual(['name', 'price'])
    expect(exact.fillRate).toEqual({ name: 1, price: 1 })
  })

  it('validates input strictly', async () => {
    const browser = createFakeBrowser(SHOP)
    const unknown = await executeTool(
      crawl,
      { url: 'https://shop.test/', depth: 3 },
      { session: browser.session },
    )
    expect(unknown.isError).toBe(true)
    const tooMany = await executeTool(
      crawl,
      { url: 'https://shop.test/', concurrency: 8 },
      { session: browser.session },
    )
    expect(tooMany.isError).toBe(true)
    const noStart = await executeTool(crawl, {}, { session: browser.session })
    expect(noStart.isError).toBe(true)
  })
})
