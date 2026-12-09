/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  ScreenTextImage,
  ScreenTextLine,
} from '@roo/browser-mcp/tools/video/native'
import { setScreenTextRecognizer } from '@roo/browser-mcp/tools/video/native'
import {
  type HelperLine,
  type HelperRunner,
  resolveAppleHelper,
  spawnHelper,
} from './local-transcription'

/**
 * On-device text recognition for the media tools: the `roo-ocr` Swift helper
 * (apps/server/native/macos/roo-ocr.swift), which runs Apple's Vision text
 * recognizer over image files and prints one JSON line per image. Frames of
 * a video (slides, code, equations, whiteboards) are read this way; nothing
 * leaves the machine.
 *
 * Lives beside the speech helper because both are built, signed and found the
 * same way (`<resourcesDir>/bin`, else the dev build in native/macos/.build).
 */

export const OCR_HELPER_NAME = 'roo-ocr'

/** Longest a background warm-up may run before it is stopped. */
const WARM_UP_TIMEOUT_MS = 120_000

/** Images per helper run; keeps one command line and one run short. */
const IMAGES_PER_RUN = 24

const LANGUAGE_TAG = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/

export class ScreenTextUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScreenTextUnavailableError'
  }
}

function clamp01(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : 0
}

/** One helper output line as an image result, or undefined if it is not one. */
export function parseScreenTextLine(
  line: HelperLine,
): ScreenTextImage | undefined {
  if (typeof line.image !== 'string') return undefined
  if (typeof line.error === 'string') {
    return { image: line.image, lines: [], error: line.error }
  }
  const lines: ScreenTextLine[] = []
  for (const raw of Array.isArray(line.lines) ? line.lines : []) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    if (typeof entry.text !== 'string' || !entry.text.trim()) continue
    const box = (entry.box ?? {}) as Record<string, unknown>
    lines.push({
      text: entry.text,
      confidence: clamp01(entry.confidence),
      box: {
        x: clamp01(box.x),
        y: clamp01(box.y),
        width: clamp01(box.width),
        height: clamp01(box.height),
      },
    })
  }
  return {
    image: line.image,
    ...(typeof line.width === 'number' && { width: line.width }),
    ...(typeof line.height === 'number' && { height: line.height }),
    lines,
  }
}

export class ScreenTextService {
  private readonly platform: NodeJS.Platform
  private readonly runHelper: HelperRunner
  private readonly helperPath: string | null
  private warmUpStarted = false

  constructor(
    deps: {
      resourcesDir?: string | null
      platform?: NodeJS.Platform
      runHelper?: HelperRunner
      /** Overrides helper lookup (tests). */
      helperPath?: string | null
    } = {},
  ) {
    this.platform = deps.platform ?? process.platform
    this.runHelper = deps.runHelper ?? spawnHelper
    this.helperPath =
      deps.helperPath !== undefined
        ? deps.helperPath
        : resolveAppleHelper({
            resourcesDir: deps.resourcesDir ?? null,
            name: OCR_HELPER_NAME,
          })
  }

  available(): boolean {
    return this.platform === 'darwin' && this.helperPath !== null
  }

  /**
   * Loads Vision's text models once, in the background at low CPU priority,
   * so the first real screen-text read does not wait for them (seconds after
   * an install or update, tens of seconds when the system has to load them).
   * One run per service; never throws, never blocks a caller.
   */
  async warmUp(): Promise<void> {
    if (this.warmUpStarted || !this.available() || !this.helperPath) return
    this.warmUpStarted = true
    try {
      await this.runHelper(
        '/usr/bin/nice',
        ['-n', '15', this.helperPath, '--warm-up'],
        { signal: AbortSignal.timeout(WARM_UP_TIMEOUT_MS) },
      )
    } catch {
      // Best effort: a missing or failing helper only means a slower first read.
    }
  }

  async recognize(input: {
    images: string[]
    languages?: string[]
    signal?: AbortSignal
  }): Promise<{ engine: string; images: ScreenTextImage[] }> {
    if (this.platform !== 'darwin') {
      throw new ScreenTextUnavailableError(
        'On-device text recognition isn’t available on this OS.',
      )
    }
    if (!this.helperPath) {
      throw new ScreenTextUnavailableError(
        'Roo’s on-device text recognition helper (roo-ocr) is missing from this build.',
      )
    }
    const languages = (input.languages ?? []).filter((tag) =>
      LANGUAGE_TAG.test(tag),
    )
    const byPath = new Map<string, ScreenTextImage>()
    for (let i = 0; i < input.images.length; i += IMAGES_PER_RUN) {
      const batch = input.images.slice(i, i + IMAGES_PER_RUN)
      const run = await this.runHelper(
        this.helperPath,
        [
          ...(languages.length ? ['--languages', languages.join(',')] : []),
          '--',
          ...batch,
        ],
        {
          signal: input.signal,
          onLine: (line) => {
            const image = parseScreenTextLine(line)
            if (image) byPath.set(image.image, image)
          },
        },
      )
      if (run.exitCode !== 0 && byPath.size === 0) {
        throw new Error(
          typeof run.result?.error === 'string'
            ? run.result.error
            : `Text recognition failed (exit ${run.exitCode}).`,
        )
      }
    }
    return {
      engine: 'apple-vision',
      images: input.images.map(
        (image) =>
          byPath.get(image) ?? {
            image,
            lines: [],
            error: 'The recognizer gave no answer for this image.',
          },
      ),
    }
  }
}

/** Gives the browser media tools on-device screen text recognition. */
export function installScreenTextRecognizer(service: ScreenTextService): void {
  setScreenTextRecognizer(
    service.available() ? (input) => service.recognize(input) : undefined,
  )
}
