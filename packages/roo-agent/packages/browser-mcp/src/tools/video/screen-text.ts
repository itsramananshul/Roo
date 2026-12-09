import { layoutOcrLines } from '../../documents/ocr'
import { type ScreenTextLine, screenTextRecognizer } from './native'

/**
 * Screen text of video frames: the on-device recognizer (Apple Vision via the
 * roo-ocr helper, installed by the server) over saved frame files, laid out
 * in reading order the same way document OCR is (documents/ocr.ts).
 */

/** Lines below this confidence are dropped from the text (kept in `lines`). */
export const SCREEN_TEXT_MIN_CONFIDENCE = 0.3

export interface FrameText {
  time: number
  path: string
  /** Reading-order text, rows separated by newlines. */
  text: string
  lines: ScreenTextLine[]
  /** Mean confidence of the kept lines, 0..1; undefined without text. */
  confidence?: number
  error?: string
}

export class ScreenTextUnavailable extends Error {
  constructor() {
    super(
      'on-device text recognition is not available here (it needs Roo’s roo-ocr helper on macOS).',
    )
    this.name = 'ScreenTextUnavailable'
  }
}

export function screenTextAvailable(): boolean {
  return screenTextRecognizer() !== undefined
}

/** Reading-order text from recognized lines, dropping unreliable ones. */
export function layoutScreenText(lines: ScreenTextLine[]): {
  text: string
  confidence?: number
} {
  const kept = lines.filter(
    (line) => line.confidence >= SCREEN_TEXT_MIN_CONFIDENCE,
  )
  if (kept.length === 0) return { text: '' }
  const text = layoutOcrLines(
    kept.map((line) => ({ text: line.text, ...line.box })),
  )
  const confidence =
    kept.reduce((sum, line) => sum + line.confidence, 0) / kept.length
  return { text, confidence: Math.round(confidence * 100) / 100 }
}

/** Recognizes the text in each frame; throws ScreenTextUnavailable without an engine. */
export async function readFrameText(
  frames: { time: number; path: string }[],
  options: { languages?: string[]; signal?: AbortSignal } = {},
): Promise<{ engine: string; frames: FrameText[] }> {
  const recognize = screenTextRecognizer()
  if (!recognize) throw new ScreenTextUnavailable()
  if (frames.length === 0) return { engine: '', frames: [] }
  const result = await recognize({
    images: frames.map((frame) => frame.path),
    ...(options.languages?.length && { languages: options.languages }),
    signal: options.signal,
  })
  const byPath = new Map(result.images.map((image) => [image.image, image]))
  return {
    engine: result.engine,
    frames: frames.map((frame) => {
      const image = byPath.get(frame.path)
      if (!image) {
        return {
          ...frame,
          text: '',
          lines: [],
          error: 'no result for this frame',
        }
      }
      const { text, confidence } = layoutScreenText(image.lines)
      return {
        time: frame.time,
        path: frame.path,
        text,
        lines: image.lines,
        ...(confidence !== undefined && { confidence }),
        ...(image.error && { error: image.error }),
      }
    }),
  }
}
