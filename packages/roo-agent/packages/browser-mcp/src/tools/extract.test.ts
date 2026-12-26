import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import ExcelJS from 'exceljs'
import { parseHTML } from 'linkedom'
import { extract, grewAfterScroll } from './extract'
import {
  type ExtractPageResult,
  type ExtractSpec,
  extractInPage,
} from './extract-page'
import { executeTool } from './framework'
import {
  autoColumnWidths,
  buildXlsx,
  neutralizeFormula,
  sanitizeSheetNames,
  toCsv,
} from './tabular'

/** exceljs types its input as its own Buffer interface; any byte array works at runtime. */
function asExcelBuffer(bytes: Uint8Array): ExcelJS.Buffer {
  return bytes as unknown as ExcelJS.Buffer
}

const FIXTURE = `<!doctype html><html><body>
<nav><ul>
  <li class="nav-item"><a href="/">Home</a></li>
  <li class="nav-item"><a href="/deals">Deals</a></li>
  <li class="nav-item"><a href="/help">Help</a></li>
  <li class="nav-item"><a href="/cart">Cart</a></li>
</ul></nav>
<main id="results">
  <div class="card product">
    <h3 class="title">Blue Kettle</h3>
    <span class="price">$24.99</span>
    <a class="more" href="/p/1">Details</a>
    <img src="/img/1.png" alt="kettle">
  </div>
  <div class="card product">
    <h3 class="title">Red Toaster</h3>
    <span class="price">$39.00</span>
    <a class="more" href="/p/2">Details</a>
    <img src="/img/2.png" alt="toaster">
  </div>
  <div class="card product">
    <h3 class="title">Green Mixer</h3>
    <span class="price">$89.50</span>
    <a class="more" href="/p/3">Details</a>
    <img src="/img/3.png" alt="mixer">
  </div>
</main>
<table>
  <caption>Quarterly sales</caption>
  <thead><tr><th>Region</th><th colspan="2">Sales</th></tr></thead>
  <tbody>
    <tr><td rowspan="2">North</td><td>Q1</td><td>100</td></tr>
    <tr><td>Q2</td><td>120</td></tr>
    <tr><td>South</td><td>Q1</td><td>90</td></tr>
  </tbody>
</table>
<div role="grid" aria-label="People">
  <div role="row"><span role="columnheader">Name</span><span role="columnheader">Age</span></div>
  <div role="row"><span role="gridcell">Ada</span><span role="gridcell">36</span></div>
  <div role="row"><span role="gridcell">Linus</span><span role="gridcell">28</span></div>
</div>
</body></html>`

/**
 * Runs the serialized in-page function the same way the tool does over CDP:
 * from its source text, against a fixture DOM. This proves the function is
 * self-contained (no module-scope references survive serialization).
 */
function runSerialized<T>(expression: string, html = FIXTURE): T {
  const { document, window } = parseHTML(html)
  const run = new Function('document', 'window', `return ${expression}`) as (
    document: unknown,
    window: unknown,
  ) => T
  return run(document, window)
}

function runExtract(spec: ExtractSpec, html = FIXTURE): ExtractPageResult {
  return runSerialized(
    `(${extractInPage.toString()})(${JSON.stringify(spec)})`,
    html,
  )
}

describe('tabular helpers', () => {
  it('quotes CSV cells per RFC 4180 with CRLF rows', () => {
    const csv = toCsv(
      ['name', 'note'],
      [
        ['Ada', 'says "hi", twice'],
        ['Line', 'one\ntwo'],
        ['n', null],
        [3, true],
      ],
    )
    expect(csv).toBe(
      'name,note\r\nAda,"says ""hi"", twice"\r\nLine,"one\ntwo"\r\nn,\r\n3,true\r\n',
    )
  })

  it('neutralizes spreadsheet formulas only when asked, keeping negative numbers', () => {
    expect(neutralizeFormula('=HYPERLINK("x")')).toBe(`'=HYPERLINK("x")`)
    expect(neutralizeFormula('@SUM(A1)')).toBe(`'@SUM(A1)`)
    expect(neutralizeFormula('-12.5')).toBe('-12.5')
    expect(neutralizeFormula('-cmd')).toBe(`'-cmd`)
    expect(toCsv(undefined, [['=1+1']])).toBe('=1+1\r\n')
    expect(toCsv(undefined, [['=1+1']], { neutralizeFormulas: true })).toBe(
      `'=1+1\r\n`,
    )
  })

  it('makes sheet names valid and unique for Excel', () => {
    expect(
      sanitizeSheetNames(['Sales/Q1', 'Sales/Q1', '', 'x'.repeat(40)]),
    ).toEqual(['Sales Q1', 'Sales Q1 (2)', 'Sheet3', 'x'.repeat(31)])
  })

  it('sizes columns from content within bounds', () => {
    expect(autoColumnWidths(['a', 'bb'], [['x'.repeat(100), 'y']])).toEqual([
      60, 6,
    ])
  })

  it('builds an xlsx that keeps page text literal (no formulas)', async () => {
    const bytes = await buildXlsx([
      { name: 'Data', header: ['a', 'b'], rows: [['=1+1', 2]] },
    ])
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(Buffer.from(bytes)))
    const sheet = workbook.getWorksheet('Data')
    expect(sheet?.getCell('A2').value).toBe('=1+1')
    expect(sheet?.getCell('B2').value).toBe(2)
    expect(sheet?.getRow(1).font?.bold).toBe(true)
    expect(sheet?.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 })
  })
})

describe('extractInPage', () => {
  it('extracts HTML tables with colspan/rowspan expanded and ARIA grids', () => {
    const result = runExtract({
      mode: 'tables',
      maxRows: 100,
      maxCellChars: 100,
      maxTables: 10,
    })
    expect(result.error).toBeUndefined()
    expect(result.datasets).toHaveLength(2)
    const [table, grid] = result.datasets
    expect(table.name).toBe('Quarterly sales')
    expect(table.header).toEqual(['Region', 'Sales', 'Sales'])
    expect(table.rows).toEqual([
      ['North', 'Q1', '100'],
      ['North', 'Q2', '120'],
      ['South', 'Q1', '90'],
    ])
    expect(grid.name).toBe('People')
    expect(grid.header).toEqual(['Name', 'Age'])
    expect(grid.rows).toEqual([
      ['Ada', '36'],
      ['Linus', '28'],
    ])
  })

  it('extracts records from an item selector and field map', () => {
    const result = runExtract({
      mode: 'records',
      itemSelector: '.card',
      fields: {
        title: { selector: '.title' },
        price: { selector: '.price' },
        link: { selector: 'a', attr: 'href' },
        alt: { selector: 'img', attr: 'alt' },
        missing: { selector: '.nope' },
      },
      maxRows: 2,
      maxCellChars: 100,
    })
    const [records] = result.datasets
    expect(records.header).toEqual(['title', 'price', 'link', 'alt', 'missing'])
    expect(records.totalRows).toBe(3)
    expect(records.rows).toHaveLength(2)
    expect(records.rows[0]).toEqual([
      'Blue Kettle',
      '$24.99',
      '/p/1',
      'kettle',
      '',
    ])
  })

  it('reports an invalid selector instead of throwing', () => {
    const result = runExtract({
      mode: 'records',
      itemSelector: '[[[',
      fields: { a: {} },
      maxRows: 10,
      maxCellChars: 100,
    })
    expect(result.error).toContain('Invalid itemSelector')
  })

  it('auto-detects the product cards over the navigation list', () => {
    const result = runExtract({ mode: 'auto', maxRows: 100, maxCellChars: 100 })
    expect(result.error).toBeUndefined()
    const [records] = result.datasets
    expect(records.source).toBe('#results > div.card.product')
    expect(records.rows).toHaveLength(3)
    const column = (name: string) =>
      records.rows.map((row) => row[records.header.indexOf(name)])
    expect(column('title')).toEqual([
      'Blue Kettle',
      'Red Toaster',
      'Green Mixer',
    ])
    expect(column('price')).toEqual(['$24.99', '$39.00', '$89.50'])
    expect(column('more_link')).toEqual(['/p/1', '/p/2', '/p/3'])
    expect(column('img_image')).toEqual([
      '/img/1.png',
      '/img/2.png',
      '/img/3.png',
    ])

    // The detected selector and fields round-trip through records mode.
    const fields = records.fields ?? {}
    const again = runExtract({
      mode: 'records',
      itemSelector: records.source,
      fields,
      maxRows: 100,
      maxCellChars: 100,
    })
    expect(again.datasets[0].rows).toEqual(records.rows)
  })

  describe('auto mode on table rows', () => {
    const autoRows = (...rows: string[]) => {
      const html = `<html><body><table><tbody>${rows
        .map((row) => `<tr>${row}</tr>`)
        .join('')}</tbody></table></body></html>`
      const bounds = { maxRows: 100, maxCellChars: 100 }
      const [records] = runExtract({ mode: 'auto', ...bounds }, html).datasets
      const again = runExtract(
        {
          mode: 'records',
          itemSelector: records.source,
          fields: records.fields ?? {},
          ...bounds,
        },
        html,
      )
      return { records, again: again.datasets[0] }
    }

    it('keeps every cell of plain rows', () => {
      const { records, again } = autoRows(
        '<td>Ada</td><td>36</td><td>London</td>',
        '<td>Linus</td><td>28</td><td>Helsinki</td>',
        '<td>Grace</td><td>45</td><td>New York</td>',
      )
      expect(records.rows).toEqual([
        ['Ada', '36', 'London'],
        ['Linus', '28', 'Helsinki'],
        ['Grace', '45', 'New York'],
      ])
      expect(again.rows).toEqual(records.rows)
    })

    it('keeps the columns apart when a cell has another class in some rows', () => {
      const { records, again } = autoRows(
        '<td>Ada</td><td>36</td><td>London</td>',
        '<td class="hot">Linus</td><td>28</td><td>Helsinki</td>',
        '<td>Grace</td><td class="neg">-45</td><td>New York</td>',
        '<th>Alan</th><td class="hot">41</td><td class="neg">Leeds</td>',
      )
      expect(records.rows).toEqual([
        ['Ada', '36', 'London'],
        ['Linus', '28', 'Helsinki'],
        ['Grace', '-45', 'New York'],
        ['Alan', '41', 'Leeds'],
      ])
      expect(again.rows).toEqual(records.rows)
    })

    it('returns fields that select the same cells when only some have a class', () => {
      const { records, again } = autoRows(
        '<td class="name">Ada</td><td>36</td><td><a href="/l">London</a></td>',
        '<td class="name">Linus</td><td>28</td><td><a href="/h">Helsinki</a></td>',
        '<td class="name">Grace</td><td>45</td><td><a href="/n">New York</a></td>',
      )
      expect(records.header).toEqual(['name', 'td', 'a', 'a_link'])
      expect(records.rows[1]).toEqual(['Linus', '28', 'Helsinki', '/h'])
      expect(again.rows).toEqual(records.rows)
    })

    it('keeps the order of the columns when the first row has an empty cell', () => {
      const { records, again } = autoRows(
        '<input type="hidden"><td>Ada</td><td></td><td>London</td>',
        '<td>Linus</td><td>28</td><td>Helsinki</td>',
        '<td>Grace</td><td>45</td><td>New York</td>',
      )
      expect(records.rows).toEqual([
        ['Ada', '', 'London'],
        ['Linus', '28', 'Helsinki'],
        ['Grace', '45', 'New York'],
      ])
      expect(again.rows).toEqual(records.rows)
    })

    it('puts the cells after a merged cell in their own column', () => {
      const { records } = autoRows(
        '<td rowspan="2">North</td><td>Q1</td><td>100</td>',
        '<td>Q2</td><td>120</td>',
        '<td>South</td><td>Q1</td><td>90</td>',
        '<td colspan="2">Total</td><td>310</td>',
      )
      expect(records.rows).toEqual([
        ['North', 'Q1', '100'],
        ['', 'Q2', '120'],
        ['South', 'Q1', '90'],
        ['Total', '', '310'],
      ])
    })
  })

  it('is deterministic', () => {
    const spec: ExtractSpec = { mode: 'auto', maxRows: 100, maxCellChars: 100 }
    expect(runExtract(spec)).toEqual(runExtract(spec))
  })
})

describe('extract tool', () => {
  let dir: string
  const previous = process.env.ROO_DIR
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'extract-tool-'))
    process.env.ROO_DIR = dir
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })

  // The page session evaluates expressions against the fixture DOM, standing
  // in for CDP Runtime.evaluate.
  function fixtureSession(): BrowserSession {
    const pageSession = {
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: { value: runSerialized(expression) },
        }),
      },
    }
    return {
      pages: {
        getSession: async () => ({ session: pageSession }),
        getInfo: () => ({ url: 'https://shop.example/list' }),
      },
    } as unknown as BrowserSession
  }

  it('saves CSV per table and returns an untrusted preview', async () => {
    const result = await executeTool(
      extract,
      { page: 1, mode: 'tables', format: 'csv', filename: 'sales' },
      { session: fixtureSession() },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as { paths: string[] }
    expect(structured.paths).toHaveLength(2)
    expect(readFileSync(structured.paths[0], 'utf8')).toBe(
      'Region,Sales,Sales\r\nNorth,Q1,100\r\nNorth,Q2,120\r\nSouth,Q1,90\r\n',
    )
    const text = result.content
      .map((item) => ('text' in item ? item.text : ''))
      .join('\n')
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
    expect(text).toContain('| North | Q1 | 100 |')
  })

  it('saves auto records as JSON objects and XLSX sheets', async () => {
    const json = await executeTool(
      extract,
      { page: 1, format: 'json' },
      { session: fixtureSession() },
    )
    const jsonPath = (json.structuredContent as { paths: string[] }).paths[0]
    const records = JSON.parse(readFileSync(jsonPath, 'utf8'))
    expect(records[1]).toMatchObject({ title: 'Red Toaster', price: '$39.00' })

    const xlsx = await executeTool(
      extract,
      { page: 1, mode: 'tables', format: 'xlsx' },
      { session: fixtureSession() },
    )
    const xlsxPath = (xlsx.structuredContent as { paths: string[] }).paths[0]
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(asExcelBuffer(readFileSync(xlsxPath)))
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
      'Quarterly sales',
      'People',
    ])
    expect(workbook.getWorksheet('People')?.getCell('A3').value).toBe('Linus')
  })

  it('requires itemSelector and fields for records mode', async () => {
    const result = await executeTool(
      extract,
      { page: 1, mode: 'records' },
      { session: fixtureSession() },
    )
    expect(result.isError).toBe(true)
  })
})

describe('grewAfterScroll', () => {
  const ctx = { signal: new AbortController().signal }

  it('keeps waiting while a lazy-load request is in flight, past the quiet window', async () => {
    let polls = 0
    let inFlight = 3
    const grew = await grewAfterScroll(
      async () => {
        polls++
        return { height: 100 }
      },
      100,
      0,
      {
        inFlight: () => (inFlight > 0 ? inFlight-- : 0),
        lastActivityAt: () => 0,
        dispose: () => {},
      },
      ctx,
      // Far past the quiet window from the start: only the in-flight
      // requests keep the wait going.
      () => 1e9,
    )
    expect(grew).toBe(false)
    expect(polls).toBe(4)
  })

  it('reports growth as soon as the page gets taller', async () => {
    let polls = 0
    const grew = await grewAfterScroll(
      async () => ({ height: ++polls >= 2 ? 180 : 100 }),
      100,
      Date.now(),
      undefined,
      ctx,
    )
    expect(grew).toBe(true)
  })
})

describe('grewAfterScroll on a page that never goes quiet', () => {
  it('stops waiting once nothing grew for the no-growth limit', async () => {
    const ctx = { signal: new AbortController().signal }
    let elapsed = 0
    const outcome = await Promise.race([
      grewAfterScroll(
        async () => ({ height: 100 }),
        100,
        0,
        // A long-poll request that never finishes.
        { inFlight: () => 1, lastActivityAt: () => 0, dispose: () => {} },
        ctx,
        () => 0,
        () => {
          elapsed += 20_000
          return elapsed
        },
      ),
      Bun.sleep(3_000).then(() => 'still waiting' as const),
    ])
    expect(outcome).toBe(false)
  })
})
