import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { writeNamedToolOutputFile } from './output-file'
import {
  buildXlsx,
  type CellValue,
  csvEncodingNote,
  encodeCsv,
  sanitizeSheetNames,
  type TabularSheet,
  toCsv,
  tooLongCell,
} from './tabular'

/**
 * Spreadsheet deliverables: `document_xlsx` (multi-sheet Excel workbook) and
 * `document_csv` (one plain table). Serialization lives in tabular.ts and is
 * shared with `extract`; these tools only validate input and name the file.
 */

const MAX_SHEETS = 50
const MAX_ROWS = 100_000

const cellNumber = z
  .number()
  .refine(
    (value) => !Number.isInteger(value) || Number.isSafeInteger(value),
    'Whole numbers beyond 9007199254740991 lose precision; send long IDs as text.',
  )
const cellInput = z.union([z.string(), cellNumber, z.boolean(), z.null()])
const formulaInput = z.object({ formula: z.string().min(1) }).strict()

const sheetInput = z
  .object({
    name: z.string().min(1).describe('Sheet tab name (max 31 chars).'),
    header: z
      .array(z.string())
      .optional()
      .describe('Header row, shown bold and frozen.'),
    rows: z
      .array(z.array(z.union([cellInput, formulaInput])))
      .max(MAX_ROWS)
      .describe(
        'Data rows. Numbers and booleans stay typed; strings are plain text, except dates in YYYY-MM-DD form, which become Excel dates. Send long IDs as text: whole numbers beyond 9007199254740991 are refused. Write a formula as {"formula": "SUM(B2:B9)"}, never with text copied from a page. Formulas like TODAY(), DATE() or A2+30 with a date in A2 are formatted as dates.',
      ),
    widths: z
      .array(z.number().positive().max(255))
      .optional()
      .describe(
        'Column widths in characters; omitted columns are sized to fit.',
      ),
    freezeHeader: z
      .boolean()
      .optional()
      .describe('Keep the header row visible while scrolling (default true).'),
  })
  .strict()

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

export const document_xlsx = defineTool({
  name: 'document_xlsx',
  description:
    'Create an Excel (.xlsx) workbook and save it as a file, returning its path. One or more sheets, each with an optional bold, frozen header row, typed cells, column widths and formulas (cells written as {"formula": "SUM(B2:B9)"}). For a single plain table that other tools will read, document_csv is simpler.',
  input: z
    .object({
      sheets: z.array(sheetInput).min(1).max(MAX_SHEETS),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'File name without the extension. Defaults to the first sheet name.',
        ),
    })
    .strict(),
  annotations: { title: 'Create an Excel workbook', readOnlyHint: true },
  handler: async (args) => {
    const sheets: TabularSheet[] = args.sheets.map((sheet) => ({
      name: sheet.name,
      header: sheet.header,
      rows: sheet.rows as CellValue[][],
      widths: sheet.widths,
      freezeHeader: sheet.freezeHeader,
    }))
    const tooLong = tooLongCell(sheets)
    if (tooLong) return errorResult(`document_xlsx: ${tooLong}`)
    const bytes = await buildXlsx(sheets)
    const path = await writeNamedToolOutputFile({
      filename: args.filename ?? args.sheets[0].name,
      extension: 'xlsx',
      content: bytes,
    })
    const rows = args.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0)
    const keptAsText = args.sheets
      .flatMap((sheet) => sheet.rows.flat())
      .filter((cell) => typeof cell === 'string' && cell.startsWith('=')).length
    const note = keptAsText
      ? `\n${keptAsText} cell(s) starting with "=" were saved as text. If you wrote them as formulas, create the file again with {"formula": "..."} cells.`
      : ''
    const originalNames = args.sheets.map((sheet) => sheet.name)
    const finalNames = sanitizeSheetNames(originalNames)
    const renamed = originalNames
      .map((name, index) => ({ from: name, to: finalNames[index] ?? name }))
      .filter(({ from, to }) => from !== to)
    const renamedNote = renamed.length
      ? `\nExcel does not allow some sheet names; saved as ${renamed
          .map(({ from, to }) => `"${to}" (from "${from}")`)
          .join(', ')}. Sheet references in formulas were updated.`
      : ''
    return textResult(
      `Saved the workbook (${args.sheets.length} sheet(s), ${rows} rows, ${bytes.length} bytes) to: ${path}${note}${renamedNote}`,
      {
        filename: fileName(path),
        path,
        bytes: bytes.length,
        sheets: args.sheets.length,
      },
    )
  },
})

export const document_csv = defineTool({
  name: 'document_csv',
  description:
    'Create a CSV file (RFC 4180, UTF-8, comma-separated) from a header and rows and save it, returning its path. Use document_xlsx for formatting, formulas or several sheets.',
  input: z
    .object({
      header: z.array(z.string()).optional().describe('Header row.'),
      rows: z.array(z.array(cellInput)).max(MAX_ROWS),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('File name without the extension. Defaults to "data".'),
    })
    .strict(),
  annotations: { title: 'Create a CSV file', readOnlyHint: true },
  handler: async (args) => {
    if (!args.header?.length && args.rows.length === 0) {
      return errorResult('document_csv: provide a header or rows.')
    }
    // Cells are often copied from a page, whose author may have planted a formula.
    const csv = toCsv(args.header, args.rows as CellValue[][], {
      neutralizeFormulas: true,
    })
    const bytes = encodeCsv(csv)
    const path = await writeNamedToolOutputFile({
      filename: args.filename ?? 'data',
      extension: 'csv',
      content: bytes,
    })
    const encoding = csvEncodingNote([bytes])
    return textResult(
      `Saved the CSV (${args.rows.length} rows, ${bytes.length} bytes) to: ${path}${encoding ? `\n${encoding}` : ''}`,
      {
        filename: fileName(path),
        path,
        bytes: bytes.length,
        rows: args.rows.length,
      },
    )
  },
})
