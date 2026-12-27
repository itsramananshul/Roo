/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Native OCR, with no bundled models.
 *
 *   macOS    osascript -l JavaScript (JXA) -> ObjC bridge -> Vision
 *            VNRecognizeTextRequest. Scanned PDF pages are rasterized with
 *            PDFKit inside the same script.
 *   Windows  Windows PowerShell 5.1 -> WinRT Windows.Media.Ocr; PDF pages are
 *            rasterized with Windows.Data.Pdf.
 *   other    OcrUnavailableError("OCR unavailable on this platform").
 *
 * Each call is one child process that reads a file path and prints JSON with
 * normalized line boxes (0..1, top-left origin). Layout reconstruction (rows,
 * column gaps) happens here in TypeScript so both engines produce the same
 * shape of text. Inputs are paths, never interpolated into script source:
 * macOS gets them as argv, Windows as environment variables.
 */

import { execFile } from 'node:child_process'

export type OcrEngineName = 'apple-vision' | 'windows-media-ocr'

/** A recognized line; coordinates are fractions of the page, origin top-left. */
export interface OcrLine {
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface OcrPage {
  /** Zero-based page index for PDFs; 0 for an image. */
  page: number
  /** Source size: pixels for images, PDF points for PDF pages. */
  width?: number
  height?: number
  lines: OcrLine[]
  /** Lines laid out as rows, with tabs between widely separated columns. */
  text: string
}

export interface OcrResult {
  engine: OcrEngineName
  pages: OcrPage[]
}

export interface OcrOptions {
  signal?: AbortSignal
}

/** Raised when this OS has no supported OCR engine; the message is user-facing. */
export class OcrUnavailableError extends Error {
  constructor(message = 'OCR unavailable on this platform') {
    super(message)
    this.name = 'OcrUnavailableError'
  }
}

/** Upper bound for pages OCR'd from one PDF. A safety bound on work, not a timeout. */
export const MAX_OCR_PDF_PAGES = 50
/** Long edge, in pixels, that PDF pages are rasterized to before recognition. */
const PDF_RENDER_LONG_EDGE = 2000
/** OCR JSON for 50 dense pages stays well below this. */
const MAX_OCR_OUTPUT_BYTES = 64 * 1024 * 1024

export function ocrEngineForPlatform(
  platform: NodeJS.Platform = process.platform,
): OcrEngineName | undefined {
  if (platform === 'darwin') return 'apple-vision'
  if (platform === 'win32') return 'windows-media-ocr'
  return undefined
}

/** Recognizes text in an image file (PNG, JPEG, GIF, BMP, TIFF, WebP and HEIC on macOS). */
export async function ocrImageFile(
  path: string,
  options: OcrOptions = {},
): Promise<OcrResult> {
  return await runOcr({ mode: 'image', path, pages: [] }, options)
}

/** Rasterizes the given zero-based PDF pages and recognizes their text. */
export async function ocrPdfPages(
  path: string,
  pages: readonly number[],
  options: OcrOptions = {},
): Promise<OcrResult> {
  const capped = [...new Set(pages)]
    .filter((page) => Number.isInteger(page) && page >= 0)
    .slice(0, MAX_OCR_PDF_PAGES)
  if (capped.length === 0) {
    const engine = ocrEngineForPlatform()
    if (!engine) throw new OcrUnavailableError()
    return { engine, pages: [] }
  }
  return await runOcr({ mode: 'pdf', path, pages: capped }, options)
}

interface OcrRequest {
  mode: 'image' | 'pdf'
  path: string
  pages: number[]
}

interface RawOcrPage {
  page?: number
  width?: number
  height?: number
  lines?: Array<{ t?: string; x?: number; y?: number; w?: number; h?: number }>
}

async function runOcr(
  request: OcrRequest,
  options: OcrOptions,
): Promise<OcrResult> {
  const engine = ocrEngineForPlatform()
  if (!engine) throw new OcrUnavailableError()
  const stdout =
    engine === 'apple-vision'
      ? await runProcess(
          'osascript',
          [
            '-l',
            'JavaScript',
            '-e',
            MACOS_JXA_SCRIPT,
            request.mode,
            request.path,
            JSON.stringify(request.pages),
            String(PDF_RENDER_LONG_EDGE),
          ],
          {},
          options.signal,
        )
      : await runProcess(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            Buffer.from(WINDOWS_POWERSHELL_SCRIPT, 'utf16le').toString(
              'base64',
            ),
          ],
          {
            ROO_OCR_MODE: request.mode,
            ROO_OCR_PATH: request.path,
            ROO_OCR_PAGES: JSON.stringify(request.pages),
            ROO_OCR_LONG_EDGE: String(PDF_RENDER_LONG_EDGE),
          },
          options.signal,
        )
  const parsed = parseOcrOutput(stdout)
  return {
    engine,
    pages: parsed.map((page) => {
      const lines = (page.lines ?? [])
        .filter((line) => typeof line.t === 'string' && line.t.trim())
        .map((line) => ({
          text: line.t as string,
          x: finite(line.x),
          y: finite(line.y),
          width: finite(line.w),
          height: finite(line.h),
        }))
      return {
        page: finite(page.page),
        width: page.width === undefined ? undefined : finite(page.width),
        height: page.height === undefined ? undefined : finite(page.height),
        lines,
        text: layoutOcrLines(lines),
      }
    }),
  }
}

function finite(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function parseOcrOutput(stdout: string): RawOcrPage[] {
  const trimmed = stdout.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('OCR engine returned unreadable output')
  }
  const record = parsed as { error?: unknown; pages?: unknown }
  if (typeof record.error === 'string') throw new Error(record.error)
  const pages = record.pages
  if (Array.isArray(pages)) return pages as RawOcrPage[]
  // PowerShell collapses a one-element array into an object.
  if (pages && typeof pages === 'object') return [pages as RawOcrPage]
  return []
}

function runProcess(
  command: string,
  args: string[],
  env: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        maxBuffer: MAX_OCR_OUTPUT_BYTES,
        windowsHide: true,
        signal,
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        if (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(
              new OcrUnavailableError(`OCR unavailable: ${command} not found`),
            )
            return
          }
          if (error.name === 'AbortError') {
            reject(error)
            return
          }
          // stdout may still carry a structured {"error": ...} from the script.
          reject(
            new Error(
              structuredError(stdout) ??
                (summarizeStderr(stderr) ||
                  `OCR engine exited with code ${String(error.code ?? 'unknown')}`),
            ),
          )
          return
        }
        resolve(stdout)
      },
    )
  })
}

function structuredError(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout.trim()) as { error?: unknown }
    return typeof parsed.error === 'string' ? parsed.error : undefined
  } catch {
    return undefined
  }
}

function summarizeStderr(stderr: string): string {
  const line = stderr
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean)
  return line ? `OCR failed: ${line.slice(0, 300)}` : ''
}

/**
 * Turns line boxes into reading-order text. Lines whose vertical centers fall
 * inside the same band form a row; within a row, a horizontal gap wider than
 * about three characters becomes a tab, so tables (invoice line items) keep
 * their columns.
 */
const PROSE_SPAN_MAX_WIDTH = 0.6

function isSpanningLine(line: OcrLine): boolean {
  return line.width <= 0 || line.width > PROSE_SPAN_MAX_WIDTH
}

export function layoutOcrLines(lines: readonly OcrLine[]): string {
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.x - b.x)
  const rows = groupOcrRows(sorted)
  const latinDominant = isLatinDominant(
    lines.map((line) => line.text).join(' '),
  )
  const boundaries = proseBoundaries(sorted, rows)
  if (boundaries) return layoutProseColumns(sorted, boundaries, latinDominant)
  return layoutOcrRows(rows, latinDominant)
}

function assignColumns(
  lines: readonly OcrLine[],
  boundaries: readonly number[],
): OcrLine[][] {
  const columns: OcrLine[][] = Array.from(
    { length: boundaries.length + 1 },
    () => [],
  )
  for (const line of lines) {
    const column = boundaries.findIndex((boundary) => line.x < boundary)
    columns[column === -1 ? boundaries.length : column]?.push(line)
  }
  return columns
}

function layoutProseColumns(
  sorted: readonly OcrLine[],
  boundaries: readonly number[],
  latinDominant: boolean,
): string {
  const parts: string[] = []
  let segment: OcrLine[] = []
  const flush = () => {
    if (segment.length === 0) return
    const columns = assignColumns(segment, boundaries)
    parts.push(
      columns
        .filter((column) => column.length > 0)
        .map((column) => layoutOcrRows(groupOcrRows(column), latinDominant))
        .join('\n'),
    )
    segment = []
  }
  for (const line of sorted) {
    if (isSpanningLine(line)) {
      flush()
      parts.push(layoutOcrRows(groupOcrRows([line]), latinDominant))
    } else {
      segment.push(line)
    }
  }
  flush()
  return parts.filter(Boolean).join('\n')
}

function groupOcrRows(sorted: readonly OcrLine[]): OcrLine[][] {
  const rows: OcrLine[][] = []
  for (const line of sorted) {
    const center = line.y + line.height / 2
    const row = rows.find((candidate) => {
      const top = Math.min(...candidate.map((entry) => entry.y))
      const bottom = Math.max(
        ...candidate.map((entry) => entry.y + entry.height),
      )
      return center >= top && center <= bottom
    })
    if (row) row.push(line)
    else rows.push([line])
  }
  return rows
}

function layoutOcrRows(
  rows: readonly OcrLine[][],
  latinDominant: boolean,
): string {
  return rows
    .map((row) => {
      const ordered = [...row].sort((a, b) => a.x - b.x)
      let text = ''
      let previous: OcrLine | undefined
      for (const entry of ordered) {
        const content = latinDominant
          ? foldCyrillicHomoglyphs(entry.text)
          : entry.text
        if (previous) {
          const charWidth =
            previous.width / Math.max(1, previous.text.length) || 0.01
          const gap = entry.x - (previous.x + previous.width)
          text += gap > charWidth * 3 ? '\t' : ' '
        }
        text += content
        previous = entry
      }
      return text
    })
    .join('\n')
}

function isProseLine(line: OcrLine): boolean {
  return line.text.trim().split(/\s+/).filter(Boolean).length >= 3
}

/**
 * Running text in columns shares line heights like a table, but every box is
 * a sentence-length line. Tables have short cells (numbers, prices, headings),
 * so when most boxes in multi-box rows are prose, read each column top to
 * bottom instead.
 */
function proseBoundaries(
  sorted: readonly OcrLine[],
  rows: readonly OcrLine[][],
): number[] | undefined {
  let multiRows = 0
  let boxes = 0
  let prose = 0
  for (const row of rows) {
    if (row.length < 2) continue
    multiRows++
    let rowProse = 0
    for (const line of row) {
      boxes++
      if (isProseLine(line)) {
        prose++
        rowProse++
      }
    }
    if (rowProse === 0) return undefined
  }
  if (multiRows < 2 || boxes === 0 || prose / boxes < 0.75) return undefined

  // Find vertical gutters between columns, ignoring full-width lines.
  const columnLines = sorted.filter((line) => !isSpanningLine(line))
  const intervals = columnLines
    .map((line) => [line.x, line.x + line.width] as [number, number])
    .sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [start, end] of intervals) {
    const last = merged.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  const boundaries: number[] = []
  for (let index = 1; index < merged.length; index++) {
    const left = merged[index - 1]
    const right = merged[index]
    if (left && right && right[0] - left[1] > 0.03) {
      boundaries.push((left[1] + right[0]) / 2)
    }
  }
  if (boundaries.length === 0) return undefined
  const columns = assignColumns(columnLines, boundaries)
  if (columns.some((column) => column.length === 0)) return undefined
  for (const column of columns) {
    const starts = column.map((line) => line.x)
    if (Math.max(...starts) - Math.min(...starts) > 0.08) return undefined
  }
  return boundaries
}

const CYRILLIC_TO_LATIN: Record<string, string> = {
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  Х: 'X',
  а: 'a',
  е: 'e',
  о: 'o',
  р: 'p',
  с: 'c',
  у: 'y',
  х: 'x',
}

function isLatinDominant(text: string): boolean {
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0
  const cyrillic = text.match(/[Ѐ-ӿ]/g)?.length ?? 0
  return latin > cyrillic * 3
}

/**
 * Vision sometimes returns look-alike Cyrillic letters for short all-caps
 * Latin words ("АСМЕ" for "ACME"), which breaks search and matching. In
 * Latin-dominant text, a word written entirely in look-alike letters is mapped
 * back; genuine Cyrillic words almost always contain other letters.
 */
export function foldCyrillicHomoglyphs(text: string): string {
  return text.replace(/[Ѐ-ӿ]+/g, (word) =>
    [...word].every((char) => char in CYRILLIC_TO_LATIN)
      ? [...word].map((char) => CYRILLIC_TO_LATIN[char]).join('')
      : word,
  )
}

/**
 * JXA program. argv: mode ('image' | 'pdf'), path, JSON page indexes, render
 * long edge. Prints {"pages": [...]} or {"error": "..."}. Vision reports
 * boxes with a bottom-left origin; they are flipped to top-left here.
 */
const MACOS_JXA_SCRIPT = String.raw`
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('Vision');
ObjC.import('PDFKit');

function recognize(handler) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.setRecognitionLevel(0);
  request.setUsesLanguageCorrection(true);
  if (request.respondsToSelector('setAutomaticallyDetectsLanguage:')) {
    request.setAutomaticallyDetectsLanguage(true);
  }
  const error = Ref();
  const ok = handler.performRequestsError($([request]), error);
  if (!ok) {
    let message = 'Vision could not read the image';
    try { message = error[0].localizedDescription.js || message; } catch (ignored) {}
    throw new Error(message);
  }
  const results = request.results;
  const lines = [];
  const count = results && !results.isNil() ? Number(results.count) : 0;
  for (let i = 0; i < count; i++) {
    const observation = results.objectAtIndex(i);
    const candidates = observation.topCandidates(1);
    if (Number(candidates.count) === 0) continue;
    const box = observation.boundingBox;
    lines.push({
      t: candidates.objectAtIndex(0).string.js,
      x: box.origin.x,
      y: 1 - box.origin.y - box.size.height,
      w: box.size.width,
      h: box.size.height,
    });
  }
  return lines;
}

function ocrImage(path) {
  const url = $.NSURL.fileURLWithPath(path);
  const image = $.NSImage.alloc.initWithContentsOfURL(url);
  if (!image || image.isNil() || Number(image.representations.count) === 0) {
    throw new Error('The file is not an image this Mac can decode');
  }
  const rep = image.representations.objectAtIndex(0);
  const width = Number(rep.pixelsWide);
  const height = Number(rep.pixelsHigh);
  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions(url, $({}));
  return [{ page: 0, width: width, height: height, lines: recognize(handler) }];
}

function ocrPdf(path, pageIndexes, longEdge) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
  if (!doc || doc.isNil()) throw new Error('Could not open the PDF');
  if (doc.isLocked) throw new Error('The PDF is password-protected');
  const pageCount = Number(doc.pageCount);
  const pages = [];
  for (const index of pageIndexes) {
    if (index >= pageCount) continue;
    const page = doc.pageAtIndex(index);
    const bounds = page.boundsForBox(0);
    const rotated = Number(page.rotation) % 180 !== 0;
    const width = rotated ? bounds.size.height : bounds.size.width;
    const height = rotated ? bounds.size.width : bounds.size.height;
    const scale = longEdge / Math.max(width, height, 1);
    const image = page.thumbnailOfSizeForBox($.NSMakeSize(width * scale, height * scale), 0);
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(image.TIFFRepresentation, $({}));
    pages.push({ page: index, width: width, height: height, lines: recognize(handler) });
  }
  return pages;
}

function run(argv) {
  try {
    const mode = argv[0];
    const path = argv[1];
    if (!$.NSFileManager.defaultManager.fileExistsAtPath(path)) throw new Error('File not found');
    const pages = mode === 'pdf' ? ocrPdf(path, JSON.parse(argv[2]), Number(argv[3])) : ocrImage(path);
    return JSON.stringify({ pages: pages });
  } catch (error) {
    return JSON.stringify({ error: String(error && error.message ? error.message : error) });
  }
}
`

/**
 * Windows PowerShell 5.1 program (WinRT projection is unavailable in pwsh 7).
 * Inputs arrive as ROO_OCR_* environment variables. Images larger than
 * OcrEngine.MaxImageDimension are scaled down while decoding.
 */
const WINDOWS_POWERSHELL_SCRIPT =
  String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
  $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $methods = [System.WindowsRuntimeSystemExtensions].GetMethods()
  $asTaskOperation = $methods | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` +
  '`' +
  String.raw`1' } | Select-Object -First 1
  $asTaskAction = $methods | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
  function Await($operation, [Type]$resultType) {
    $task = $asTaskOperation.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $null = $task.Wait(-1)
    return $task.Result
  }
  function AwaitAction($action) {
    $task = $asTaskAction.Invoke($null, @($action))
    $null = $task.Wait(-1)
  }

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { throw 'No OCR language is installed for this Windows user profile.' }
  $maxDimension = [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension

  function Recognize($stream) {
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $width = [double]$decoder.OrientedPixelWidth
    $height = [double]$decoder.OrientedPixelHeight
    $scale = [Math]::Min(1.0, $maxDimension / [Math]::Max($width, $height))
    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    $transform.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor([double]$decoder.PixelWidth * $scale))
    $transform.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor([double]$decoder.PixelHeight * $scale))
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $scaledWidth = [double]$bitmap.PixelWidth
    $scaledHeight = [double]$bitmap.PixelHeight
    $lines = New-Object System.Collections.ArrayList
    foreach ($line in $result.Lines) {
      $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
      foreach ($word in $line.Words) {
        $rect = $word.BoundingRect
        $minX = [Math]::Min($minX, $rect.X); $minY = [Math]::Min($minY, $rect.Y)
        $maxX = [Math]::Max($maxX, $rect.X + $rect.Width); $maxY = [Math]::Max($maxY, $rect.Y + $rect.Height)
      }
      if ($minX -eq [double]::MaxValue) { continue }
      $null = $lines.Add([ordered]@{ t = $line.Text; x = $minX / $scaledWidth; y = $minY / $scaledHeight; w = ($maxX - $minX) / $scaledWidth; h = ($maxY - $minY) / $scaledHeight })
    }
    return @{ width = $width; height = $height; lines = $lines }
  }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:ROO_OCR_PATH)) ([Windows.Storage.StorageFile])
  $pages = New-Object System.Collections.ArrayList
  if ($env:ROO_OCR_MODE -eq 'pdf') {
    $document = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
    if ($document.IsPasswordProtected) { throw 'The PDF is password-protected' }
    $longEdge = [double]$env:ROO_OCR_LONG_EDGE
    foreach ($index in (ConvertFrom-Json $env:ROO_OCR_PAGES)) {
      if ($index -ge $document.PageCount) { continue }
      $page = $document.GetPage([uint32]$index)
      $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
      $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
      $pageScale = $longEdge / [Math]::Max($page.Size.Width, $page.Size.Height)
      $options.DestinationWidth = [uint32][Math]::Round($page.Size.Width * $pageScale)
      $options.DestinationHeight = [uint32][Math]::Round($page.Size.Height * $pageScale)
      AwaitAction ($page.RenderToStreamAsync($stream, $options))
      $recognized = Recognize $stream
      $null = $pages.Add([ordered]@{ page = [int]$index; width = $page.Size.Width; height = $page.Size.Height; lines = $recognized.lines })
      $page.Dispose()
      $stream.Dispose()
    }
  } else {
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $recognized = Recognize $stream
    $null = $pages.Add([ordered]@{ page = 0; width = $recognized.width; height = $recognized.height; lines = $recognized.lines })
    $stream.Dispose()
  }
  ConvertTo-Json -InputObject @{ pages = $pages } -Depth 6 -Compress
} catch {
  ConvertTo-Json -InputObject @{ error = $_.Exception.Message } -Compress
}
`
