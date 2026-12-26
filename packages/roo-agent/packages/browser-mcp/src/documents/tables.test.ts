import { describe, expect, it } from 'bun:test'
import JSZip from 'jszip'
import { extractDocument } from './extract'
import { CELL_BREAK, withLineBreaks } from './tables'

const page = async (table: string) =>
  (
    await extractDocument({
      name: 'page.html',
      bytes: new TextEncoder().encode(
        `<html><body><p>Before</p><table>${table}</table><p>After</p></body></html>`,
      ),
    })
  ).text

/** The same table in a Word file; `cells` are the insides of its cells. */
async function word(...rows: string[][]): Promise<string> {
  const zip = new JSZip()
  const line = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
  const table = rows.map(
    (row) =>
      `<w:tr>${row
        .map((cell) => {
          const [, properties, text] = /^(<.*>)?(.*)$/.exec(cell) ?? []
          return `<w:tc><w:tcPr>${properties ?? ''}</w:tcPr>${text.split('/').map(line).join('')}</w:tc>`
        })
        .join('')}</w:tr>`,
  )
  zip.file(
    'word/document.xml',
    `<w:document><w:body>${line('Before')}<w:tbl>${table.join('')}</w:tbl>${line('After')}</w:body></w:document>`,
  )
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  return (await extractDocument({ name: 'table.docx', bytes })).text
}

describe('the text of tables', () => {
  it('has a line for each row, however the page is written', async () => {
    const text = 'Before\nName\tAda\nPhone\t555\n\nAfter'
    for (const between of ['', '\n', '\n    ', '\r\n\t'])
      expect(
        await page(
          ['<tr>', '<td>Name</td>', '<td>Ada</td>', '</tr>']
            .concat('<tr>', '<td>Phone</td>', '<td>555</td>', '</tr>')
            .join(between),
        ),
      ).toBe(text)
    expect(await page('<tr><td>Name<td>Ada<tr><td>Phone<td>555')).toBe(text)
    expect(
      await page(
        '<tr><td>\n  Name\n  </td><td>\n  Ada\n</td></tr><tr><td>Phone</td><td>555</td></tr>',
      ),
    ).toBe(text)
    expect(await word(['Name', 'Ada'], ['Phone', '555'])).toMatch(
      /^Before\n+Name\tAda\nPhone\t555\n+After$/,
    )
  })

  it('keeps the place of empty and merged cells', async () => {
    const rows = 'Name\t\tBob\n\tx\ty'
    expect(
      await page(
        '<tr><td>Name</td><td></td><td>Bob</td></tr><tr><td> </td><td>x</td><td>y</td></tr>',
      ),
    ).toContain(rows)
    expect(
      await page(
        '<tr><td rowspan="2">Name</td><td colspan="2">Bob</td></tr><tr><td>x</td><td>y</td></tr>',
      ),
    ).toContain('Name\tBob\n\tx\ty')
    expect(await word(['Name', '', 'Bob'], ['', 'x', 'y'])).toContain(rows)
    expect(
      await word(
        ['<w:gridSpan w:val="2"/>Applicant', 'Spouse'],
        ['a', 'b', 'c'],
      ),
    ).toContain('Applicant\t\tSpouse\na\tb\tc')
  })

  it('keeps the lines of a cell in it', async () => {
    const text = `Ada\t555${CELL_BREAK}a@example.com\nBob\t666`
    expect(
      await page(
        '<tr><td>Ada</td><td>555<br>a@example.com</td></tr><tr><td>Bob</td><td>666</td></tr>',
      ),
    ).toContain(text)
    expect(await word(['Ada', '555/a@example.com'], ['Bob', '666'])).toContain(
      text,
    )
    expect(withLineBreaks(text)).toBe('Ada\t555\na@example.com\nBob\t666')
  })

  it('keeps cells apart that have lost their table', async () => {
    const { text } = await extractDocument({
      name: 'piece.html',
      bytes: new TextEncoder().encode('<tr><td>Name</td><td>Ada</td></tr>'),
    })
    expect(text).toBe('Name\tAda')
  })

  it('writes the columns of a page below each other', async () => {
    expect(
      await page(
        '<tr><td>Contact<br>555<br>London</td><td>Ada<br>Engineer</td></tr>',
      ),
    ).toContain('Contact\n555\nLondon\nAda\nEngineer')
    expect(
      await page(
        '<tr><td><table><tr><td>Name</td><td>Ada</td></tr><tr><td>Phone</td><td>555</td></tr></table></td><td>x</td></tr>',
      ),
    ).toMatch(/Name\tAda\nPhone\t555\n+x/)
  })
})
