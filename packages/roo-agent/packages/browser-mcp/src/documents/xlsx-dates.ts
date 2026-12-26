/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Excel stores a date as a day count (24 December 2026 is 46380); only the
 * cell's number format says that it is a date. This reads those formats, so
 * dates come out as dates instead of meaningless numbers.
 */

import { decodeXmlEntities } from './text'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Formats Excel defines by number and leaves out of the file. */
const BUILT_IN_DATE_FORMATS: Array<[from: number, to: number, code: string]> = [
  [14, 17, 'yyyy-mm-dd'],
  [18, 18, 'h:mm'],
  [19, 19, 'h:mm:ss'],
  [20, 20, 'h:mm'],
  [21, 21, 'h:mm:ss'],
  [22, 22, 'yyyy-mm-dd h:mm'],
  // East Asian formats.
  [27, 31, 'yyyy-mm-dd'],
  [32, 32, 'h:mm'],
  [33, 33, 'h:mm:ss'],
  [34, 36, 'yyyy-mm-dd'],
  [45, 45, 'mm:ss'],
  [47, 47, 'mm:ss.0'],
  [50, 58, 'yyyy-mm-dd'],
]

/** What a cell's number format shows of a day count. */
interface DateFormat {
  date: boolean
  time: boolean
  seconds: boolean
}

export interface DateStyles {
  /** By style index (`s` on a cell), for date and time styles only. */
  formats: Map<number, DateFormat>
  /** Workbooks from old Macs count days from 1904. */
  from1904: boolean
}

/** Finds the cell styles that show a number as a date or a time. */
export function parseDateStyles(
  stylesXml: string | undefined,
  workbookXml: string | undefined,
): DateStyles {
  const formats = new Map<number, DateFormat>()
  const custom = new Map<number, string>()
  // Conditional formats (<dxfs>) have formats of their own, numbered apart.
  const cellFormats =
    /<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/.exec(stylesXml ?? '')?.[1] ?? ''
  for (const [tag] of cellFormats.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(/\bnumFmtId="(\d+)"/.exec(tag)?.[1])
    const code = decodeXmlEntities(
      /\bformatCode="([^"]*)"/.exec(tag)?.[1] ?? '',
    )
    custom.set(id, code)
  }
  const cellStyles =
    /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml ?? '')?.[1] ?? ''
  let index = 0
  for (const [tag] of cellStyles.matchAll(/<xf\b[^>]*>/g)) {
    const id = Number(/\bnumFmtId="(\d+)"/.exec(tag)?.[1] ?? 0)
    const code = custom.get(id) ?? builtInFormat(id)
    const format = code === undefined ? undefined : dateFormat(code)
    if (format) formats.set(index, format)
    index += 1
  }
  return {
    formats,
    from1904: /<workbookPr\b[^>]*\bdate1904="(?:1|true)"/.test(
      workbookXml ?? '',
    ),
  }
}

function builtInFormat(id: number): string | undefined {
  return BUILT_IN_DATE_FORMATS.find(([from, to]) => id >= from && id <= to)?.[2]
}

/**
 * The parts of a date or time, also the Japanese era (g, e) and the letters
 * that French and German use (j, a, t). Other words in Latin letters are units
 * ("0 km", "CHF") or a name ("Standard").
 */
const DATE_PARTS =
  /am\/pm|a\/p|y{1,4}|m{1,5}|d{1,4}|h{1,2}|s{1,2}|g{1,3}|e{1,4}|j{2,4}|a{3,4}|t{1,4}/gi

/**
 * What a format code shows, undefined when it formats a plain number. Quoted
 * text, escaped characters and [colors] are no part of the format, and an
 * elapsed time ([h]:mm) is an amount, not a moment.
 */
function dateFormat(code: string): DateFormat | undefined {
  const [positive] = code.split(';')
  if (/\[(?:h+|m+|s+)\]/i.test(positive)) return undefined
  const parts = positive
    .replace(/"[^"]*"|\\.|_.|\*.|\[[^\]]*\]/g, '')
    // Parts of a second: "mm:ss.00".
    .replace(/(s)[.,]0+/gi, '$1')
  // A place for a digit (0, # or ?) makes it a number, whatever else is there.
  if (/[0#?]/.test(parts)) return undefined
  if (/\p{Script=Latin}/u.test(parts.replace(DATE_PARTS, ''))) return undefined
  const time = /[hs]/i.test(parts)
  if (!time && !/[dmy]/i.test(parts)) return undefined
  // Next to hours or seconds, "m" is minutes.
  return {
    date: /[dy]/i.test(parts) || !time,
    time,
    seconds: /s/i.test(parts),
  }
}

/** "15:30", with seconds when there are any or `seconds` asks for them. */
function clockText(ms: number, seconds: boolean): string {
  const two = (value: number) => String(value).padStart(2, '0')
  const minutes = `${two(Math.floor(ms / HOUR_MS))}:${two(Math.floor(ms / MINUTE_MS) % 60)}`
  const rest = ms % MINUTE_MS
  if (!seconds && rest === 0) return minutes
  const fraction = rest % SECOND_MS
  const decimals = fraction
    ? `.${String(fraction).padStart(3, '0').replace(/0+$/, '')}`
    : ''
  return `${minutes}:${two(Math.floor(rest / SECOND_MS))}${decimals}`
}

/** The cell's date or time as ISO text, or undefined when it is a number. */
export function dateText(
  raw: string,
  styleIndex: number,
  styles: DateStyles,
): string | undefined {
  const format = styles.formats.get(styleIndex)
  const serial = Number(raw)
  if (!format || raw.trim() === '' || !(serial >= 0)) return undefined
  const ms = Math.round(serial * DAY_MS)
  // Only a clock and no more than a year of days: hours that were added up.
  if (!format.date && serial < 366) return clockText(ms, format.seconds)
  // The count from 1900 has no day 0.
  if (!styles.from1904 && ms < DAY_MS)
    return format.time ? clockText(ms, format.seconds) : undefined
  // Excel's day 60 is 29 February 1900, which never existed; days before it
  // are one off from the later count.
  const epoch = styles.from1904
    ? Date.UTC(1904, 0, 1)
    : Date.UTC(1899, 11, serial < 60 ? 31 : 30)
  const date = new Date(epoch + ms)
  // Excel's last year is 9999.
  if (!(date.getUTCFullYear() <= 9999)) return undefined
  const day = date.toISOString().slice(0, 10)
  return format.time ? `${day} ${clockText(ms % DAY_MS, format.seconds)}` : day
}
