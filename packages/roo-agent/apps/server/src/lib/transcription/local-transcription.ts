/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, join, resolve, win32 } from 'node:path'
import { makeTemporaryFolder } from '@roo/shared/private-folder'
import { isoLanguage } from './transcription-providers'

/**
 * Speech-to-text that never leaves the machine, for voice input.
 *
 * - `apple`: the `roo-transcribe` Swift helper (apps/server/native/macos),
 *   which runs Apple's SpeechAnalyzer/SpeechTranscriber on macOS 26+ and
 *   falls back to on-device SFSpeechRecognizer on older macOS. Its language
 *   models are system assets downloaded through AssetInventory.
 * - `whisper`: a whisper.cpp CLI and ggml model. Windows builds ship one in
 *   `<resourcesDir>/bin/whisper` and `<resourcesDir>/models/whisper`, and it is
 *   the on-device engine there; elsewhere it is one the user installed, which
 *   Roo only detects.
 *
 * Both read audio files that AVFoundation / whisper.cpp understand, so the
 * extension uploads 16 kHz mono WAV for these engines (MediaRecorder's WebM has
 * no AVFoundation demuxer).
 */

export const LOCAL_HELPER_NAME = 'roo-transcribe'

/** Where `native/macos/build.sh` puts the helper without a resources dir. */
const DEV_HELPER_PATH = resolve(
  import.meta.dir,
  '../../../native/macos/.build',
  LOCAL_HELPER_NAME,
)

export const LOCAL_UNSUPPORTED_OS_MESSAGE =
  'Local transcription isn’t available on this OS yet.'

export type LocalEngine = 'apple' | 'whisper'

export type PermissionStatus =
  | 'authorized'
  | 'denied'
  | 'restricted'
  | 'not-determined'
  | 'unknown'

export type ModelStatus =
  | 'installed'
  | 'not-installed'
  | 'downloading'
  | 'unsupported'
  | 'unknown'

export interface DownloadState {
  state: 'idle' | 'downloading' | 'done' | 'failed'
  locale?: string
  /** 0..1 while downloading, when the system reports progress. */
  fraction?: number
  error?: string
}

export interface AppleLocalStatus {
  available: boolean
  /** Why it is unavailable, in words the settings page can show. */
  reason?: string
  /** `whisper`: off macOS, the whisper.cpp Roo ships (or one installed). */
  engine?: 'speech-analyzer' | 'sf-speech' | 'whisper'
  /** The supported locale the requested language maps to, if any. */
  locale?: string | null
  requestedLocale?: string
  modelStatus: ModelStatus
  /** Locales whose model is already on this Mac. */
  installedLocales: string[]
  permission: { required: boolean; status: PermissionStatus }
  download: DownloadState
}

export interface WhisperLocalStatus {
  available: boolean
  binary: string | null
  model: string | null
  reason?: string
}

export interface LocalTranscriptionStatus {
  platform: NodeJS.Platform
  apple: AppleLocalStatus
  whisper: WhisperLocalStatus
}

export type LocalTranscriptionErrorCode =
  | 'unsupported_os'
  | 'helper_missing'
  | 'unsupported_format'
  | 'model_not_installed'
  | 'locale_unsupported'
  | 'permission_denied'
  | 'whisper_missing'
  | 'local_error'

export class LocalTranscriptionError extends Error {
  constructor(
    readonly code: LocalTranscriptionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'LocalTranscriptionError'
  }
}

/** One JSON object per stdout line; the last one is the result. */
export type HelperLine = Record<string, unknown>

export interface HelperRun {
  exitCode: number
  /** The last JSON line, for roo-transcribe. */
  result: HelperLine | null
  /** All of stdout, for plain-text tools such as whisper.cpp. */
  stdout: string
}

export type HelperRunner = (
  binary: string,
  args: string[],
  options?: {
    onLine?: (line: HelperLine) => void
    signal?: AbortSignal
    cwd?: string
    /** Fed to the helper's standard input, which is empty otherwise. */
    stdin?: Uint8Array
    /** Test seam for HELPER_KILL_GRACE_MS. */
    killGraceMs?: number
  },
) => Promise<HelperRun>

/** How long a stopped helper gets to exit on SIGTERM before SIGKILL. */
const HELPER_KILL_GRACE_MS = 2_000

/**
 * Spawns a helper and parses its JSON-lines stdout. stderr is system noise.
 *
 * Stop (the signal) always ends the run: the helper gets SIGTERM, then
 * SIGKILL if it is still alive after a grace period, and reading stops once it
 * has exited even if something it started still holds stdout open. A signal
 * that is already aborted stops the helper at once.
 */
export const spawnHelper: HelperRunner = async (binary, args, options) => {
  const signal = options?.signal
  const child = Bun.spawn([binary, ...args], {
    stdout: 'pipe',
    stderr: 'ignore',
    stdin: options?.stdin ?? 'ignore',
    cwd: options?.cwd,
    // whisper-cli.exe is a console program: no console window on Windows.
    windowsHide: true,
  })
  const reader = child.stdout.getReader()
  let forceKill: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    child.kill('SIGTERM')
    forceKill = setTimeout(
      () => child.kill('SIGKILL'),
      options?.killGraceMs ?? HELPER_KILL_GRACE_MS,
    )
    void child.exited.then(() => reader.cancel().catch(() => {}))
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  let result: HelperLine | null = null
  let buffer = ''
  let stdout = ''
  const decoder = new TextDecoder()
  const take = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    try {
      const parsed = JSON.parse(trimmed) as HelperLine
      result = parsed
      options?.onLine?.(parsed)
    } catch {
      // Not ours (a framework printed to stdout); ignore it.
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      stdout += text
      buffer += text
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        take(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    }
    take(buffer)
    const exitCode = await child.exited
    return { exitCode, result, stdout }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (forceKill) clearTimeout(forceKill)
  }
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The packaged helper in `<resourcesDir>/bin`, else a dev build. */
export function resolveAppleHelper(input: {
  resourcesDir?: string | null
  isExecutable?: (path: string) => boolean
  devPath?: string
  /** Helper binary name; roo-transcribe by default (roo-ocr sits beside it). */
  name?: string
}): string | null {
  const isExecutable = input.isExecutable ?? isExecutableFile
  const name = input.name ?? LOCAL_HELPER_NAME
  const candidates = [
    input.resourcesDir?.trim()
      ? join(input.resourcesDir.trim(), 'bin', name)
      : null,
    input.devPath ?? resolve(DEV_HELPER_PATH, '..', name),
  ]
  return candidates.find((path) => path && isExecutable(path)) ?? null
}

const WHISPER_BINARIES = ['whisper-cli', 'whisper-cpp']

/** Package-manager prefixes a GUI-launched server's PATH usually lacks. */
const WHISPER_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

function whisperModelDirs(home: string): string[] {
  return [
    '/opt/homebrew/share/whisper-cpp',
    '/opt/homebrew/share/whisper.cpp',
    '/usr/local/share/whisper-cpp',
    '/usr/local/share/whisper.cpp',
    join(home, '.cache', 'whisper.cpp'),
    join(home, '.cache', 'whisper-cpp'),
    join(home, 'whisper.cpp', 'models'),
    join(home, '.whisper.cpp', 'models'),
    join(home, 'Library', 'Application Support', 'whisper.cpp'),
  ]
}

function listDirectory(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * whisper.cpp's model naming: `ggml-<size>[.en][-q5_0].bin`. Bigger is more
 * accurate and slower; prefer the largest one present. whisper.cpp's own
 * `for-tests-*` files hold no weights and are skipped.
 */
const WHISPER_SIZE_RANK = ['tiny', 'base', 'small', 'medium', 'large', 'turbo']

function whisperModelRank(file: string): number {
  const name = file.toLowerCase()
  const index = WHISPER_SIZE_RANK.findIndex((size) => name.includes(size))
  return index < 0 ? -1 : index
}

/** whisper.cpp's `.en` models handle English only; the others are multilingual. */
export function isEnglishOnlyWhisperModel(path: string): boolean {
  return /\.en(?:[-.]|$)/i.test(basename(path))
}

/** Best model in the given folders, preferring multilingual ones before size. */
function findWhisperModel(
  dirs: readonly string[],
  listDir: (dir: string) => string[],
): string | null {
  const found = dirs.flatMap((dir) =>
    listDir(dir)
      .filter(
        (file) =>
          file.startsWith('ggml-') &&
          file.endsWith('.bin') &&
          !file.includes('for-tests'),
      )
      .map((file) => join(dir, file)),
  )
  if (found.length === 0) return null
  const multilingual = found.filter((path) => !isEnglishOnlyWhisperModel(path))
  const pool = multilingual.length > 0 ? multilingual : found
  pool.sort(
    (a, b) => whisperModelRank(basename(b)) - whisperModelRank(basename(a)),
  )
  return pool[0] ?? null
}

/** The whisper.cpp Roo ships in its resources (Windows builds). */
function bundledWhisperDirs(resourcesDir: string | null | undefined): {
  bin: string[]
  models: string[]
} {
  const dir = resourcesDir?.trim()
  if (!dir) return { bin: [], models: [] }
  return {
    bin: [join(dir, 'bin', 'whisper')],
    models: [join(dir, 'models', 'whisper')],
  }
}

/** Finds a whisper.cpp CLI and a ggml model, Roo's own first. Detection only. */
export function detectWhisper(
  input: {
    env?: Record<string, string | undefined>
    home?: string
    resourcesDir?: string | null
    platform?: NodeJS.Platform
    isExecutable?: (path: string) => boolean
    listDir?: (dir: string) => string[]
    isFile?: (path: string) => boolean
  } = {},
): WhisperLocalStatus {
  const isFile = input.isFile ?? isRegularFile
  const env = input.env ?? process.env
  const isExecutable = input.isExecutable ?? isExecutableFile
  const listDir = input.listDir ?? listDirectory
  const home = input.home ?? homedir()
  const platform = input.platform ?? process.platform
  const bundled = bundledWhisperDirs(input.resourcesDir)

  const pathDirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const binDirs = [
    ...new Set([...bundled.bin, ...pathDirs, ...WHISPER_BIN_DIRS]),
  ]
  const names = WHISPER_BINARIES.map((name) =>
    platform === 'win32' ? `${name}.exe` : name,
  )
  let binary: string | null = null
  for (const name of names) {
    for (const dir of binDirs) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) {
        binary = candidate
        break
      }
    }
    if (binary) break
  }

  const explicitModel = env.WHISPER_CPP_MODEL?.trim()
  let model: string | null = null
  if (explicitModel && isFile(explicitModel)) model = explicitModel
  if (!model) {
    const bundledModel = findWhisperModel(bundled.models, listDir)
    const homeModel = findWhisperModel(whisperModelDirs(home), listDir)
    model =
      bundledModel && !isEnglishOnlyWhisperModel(bundledModel)
        ? bundledModel
        : homeModel && !isEnglishOnlyWhisperModel(homeModel)
          ? homeModel
          : (bundledModel ?? homeModel)
  }

  if (!binary) {
    return {
      available: false,
      binary: null,
      model,
      reason: 'whisper.cpp (whisper-cli) isn’t installed.',
    }
  }
  if (!model) {
    return {
      available: false,
      binary,
      model: null,
      reason:
        'whisper.cpp is installed but no ggml model was found. Download one (for example ggml-base.bin) into ~/.cache/whisper.cpp, or set WHISPER_CPP_MODEL.',
    }
  }
  return { available: true, binary, model }
}

const LANGUAGE_TAG = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/

/** A BCP 47 tag safe to hand to a helper, or undefined (use the default). */
export function safeLanguageTag(tag: string | undefined): string | undefined {
  const trimmed = tag?.trim()
  return trimmed && LANGUAGE_TAG.test(trimmed) ? trimmed : undefined
}

/** File extensions AVFoundation reads, by upload media type. */
const LOCAL_AUDIO_EXTENSIONS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/aiff': 'aiff',
  'audio/x-aiff': 'aiff',
  'audio/x-caf': 'caf',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
}

export function localAudioExtension(mediaType: string): string | undefined {
  return LOCAL_AUDIO_EXTENSIONS[
    mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
  ]
}

const PERMISSION_VALUES: PermissionStatus[] = [
  'authorized',
  'denied',
  'restricted',
  'not-determined',
]
const MODEL_VALUES: ModelStatus[] = [
  'installed',
  'not-installed',
  'downloading',
  'unsupported',
]

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function oneOf<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

const HELPER_CODES: Record<string, LocalTranscriptionErrorCode> = {
  model_not_installed: 'model_not_installed',
  locale_unsupported: 'locale_unsupported',
  permission_denied: 'permission_denied',
  bad_audio: 'unsupported_format',
  unavailable: 'unsupported_os',
}

/** macOS 13 to 25 fetches a language's model when Dictation is turned on. */
function dictationModelMessage(locale = 'your language'): string {
  return `The on-device dictation model for ${locale} isn’t installed. Turn on Dictation for this language in System Settings → Keyboard.`
}

/** The codes whisper.cpp knows (`g_lang` in whisper.cpp). */
const WHISPER_LANGUAGES = new Set(
  (
    'en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ' +
    'ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk ' +
    'br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu ' +
    'am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue'
  ).split(' '),
)

/** Languages whisper.cpp knows under another code than BCP 47 gives them. */
const WHISPER_LANGUAGE_ALIASES: Record<string, string> = {
  nb: 'no',
  fil: 'tl',
  jv: 'jw',
}

/**
 * The language for whisper.cpp's `-l`. It exits 0 without any text for a code
 * it doesn't know, so those are left for it to detect.
 */
function whisperLanguage(iso: string | undefined): string {
  const code = WHISPER_LANGUAGE_ALIASES[iso ?? ''] ?? iso
  return code && WHISPER_LANGUAGES.has(code) ? code : 'auto'
}

/** When a word was said, in seconds from the start of the audio. */
export interface WordTiming {
  text: string
  start: number
  end: number
  confidence?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** The helper's `words` array, keeping only well-formed entries. */
export function parseWordTimings(value: unknown): WordTiming[] {
  if (!Array.isArray(value)) return []
  const words: WordTiming[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const start = finiteNumber(record.start)
    const end = finiteNumber(record.end)
    if (typeof record.text !== 'string' || start === undefined) continue
    const confidence = finiteNumber(record.confidence)
    words.push({
      text: record.text,
      start,
      end: Math.max(start, end ?? start),
      ...(confidence !== undefined && { confidence }),
    })
  }
  return words
}

export interface AudioConversion {
  path: string
  format: 'wav' | 'm4a'
  /** Seconds written. */
  duration: number
  sampleRate: number
  channels: number
  bytes: number
  /** Length of the whole input, when the helper could tell. */
  sourceDuration?: number
}

export interface TranslationResult {
  texts: string[]
  source: string
  target: string
  engine: string
  /** The texts were already in the target language. */
  unchanged?: boolean
}

export type HelperErrorCode =
  | 'unsupported_os'
  | 'helper_missing'
  | 'not_installed'
  | 'unsupported'
  | 'unknown_language'
  | 'bad_audio'
  | 'no_audio'
  | 'bad_range'
  | 'failed'

/** A failed convert/translate run, with the helper's own code. */
export class LocalHelperError extends Error {
  constructor(
    readonly code: HelperErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'LocalHelperError'
  }
}

const KNOWN_HELPER_ERRORS = new Set<HelperErrorCode>([
  'not_installed',
  'unsupported',
  'unknown_language',
  'bad_audio',
  'no_audio',
  'bad_range',
])

function helperFailure(run: HelperRun, what: string): LocalHelperError {
  const code = run.result?.code
  const known =
    typeof code === 'string' && KNOWN_HELPER_ERRORS.has(code as HelperErrorCode)
  return new LocalHelperError(
    known ? (code as HelperErrorCode) : 'failed',
    typeof run.result?.error === 'string'
      ? run.result.error
      : `${what} failed (exit ${run.exitCode}).`,
  )
}

interface LocalTranscriptionDeps {
  resourcesDir?: string | null
  platform?: NodeJS.Platform
  runHelper?: HelperRunner
  /** Overrides helper lookup (tests). */
  helperPath?: string | null
  detectWhisper?: () => WhisperLocalStatus
}

/**
 * Owns the local engines: status, the one-time model download (one at a time
 * per locale, progress kept in memory for the settings page) and transcription.
 */
export class LocalTranscriptionService {
  private readonly platform: NodeJS.Platform
  private readonly runHelper: HelperRunner
  private readonly resourcesDir: string | null
  private readonly helperOverride: string | null | undefined
  private readonly whisperDetector: () => WhisperLocalStatus
  private readonly downloads = new Map<string, DownloadState>()

  constructor(deps: LocalTranscriptionDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.runHelper = deps.runHelper ?? spawnHelper
    this.resourcesDir = deps.resourcesDir ?? null
    this.helperOverride = deps.helperPath
    this.whisperDetector =
      deps.detectWhisper ??
      (() =>
        detectWhisper({
          resourcesDir: this.resourcesDir,
          platform: this.platform,
        }))
  }

  private helper(): string | null {
    if (this.helperOverride !== undefined) return this.helperOverride
    return resolveAppleHelper({ resourcesDir: this.resourcesDir })
  }

  private downloadKey(language: string | undefined): string {
    return language?.toLowerCase().replace('_', '-') || 'default'
  }

  private downloadFor(language: string | undefined, locale?: string | null) {
    return (
      this.downloads.get(this.downloadKey(language)) ??
      (locale ? this.downloads.get(this.downloadKey(locale)) : undefined) ?? {
        state: 'idle' as const,
      }
    )
  }

  async status(languageInput?: string): Promise<LocalTranscriptionStatus> {
    const language = safeLanguageTag(languageInput)
    return {
      platform: this.platform,
      apple: await this.appleStatus(language),
      whisper: this.whisperDetector(),
    }
  }

  private unavailable(reason: string): AppleLocalStatus {
    return {
      available: false,
      reason,
      modelStatus: 'unknown',
      installedLocales: [],
      permission: { required: false, status: 'unknown' },
      download: { state: 'idle' },
    }
  }

  private async appleStatus(language?: string): Promise<AppleLocalStatus> {
    if (this.platform !== 'darwin') return this.deviceWhisperStatus(language)
    const helper = this.helper()
    if (!helper) {
      return this.unavailable(
        'Roo’s on-device speech helper (roo-transcribe) is missing from this build.',
      )
    }
    const args = ['status', ...(language ? ['--locale', language] : [])]
    let run: HelperRun
    try {
      run = await this.runHelper(helper, args)
    } catch (error) {
      return this.unavailable(
        `The on-device speech helper couldn’t start: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const out = run.result
    if (!out || typeof out.error === 'string') {
      return this.unavailable(
        typeof out?.error === 'string'
          ? out.error
          : 'The on-device speech helper gave no answer.',
      )
    }
    const locale = typeof out.locale === 'string' ? out.locale : null
    const download = this.downloadFor(language, locale)
    let modelStatus = oneOf(out.modelStatus, MODEL_VALUES, 'unknown')
    if (download.state === 'downloading') modelStatus = 'downloading'
    // Roo can't download a model for SFSpeechRecognizer; only macOS can.
    const needsDictation =
      out.engine === 'sf-speech' && modelStatus === 'not-installed'
    const available =
      out.available === true && modelStatus !== 'unsupported' && !needsDictation
    return {
      available,
      ...(!available && {
        reason: needsDictation
          ? dictationModelMessage(locale ?? language)
          : out.available === true
            ? `This Mac has no on-device speech model for ${language ?? 'your language'}.`
            : 'On-device speech recognition isn’t available on this Mac.',
      }),
      engine:
        out.engine === 'sf-speech' ? 'sf-speech' : ('speech-analyzer' as const),
      locale,
      requestedLocale:
        typeof out.requestedLocale === 'string'
          ? out.requestedLocale
          : undefined,
      modelStatus,
      installedLocales: stringList(out.installedLocales),
      permission: {
        required: out.authorizationRequired === true,
        status: oneOf(out.authorization, PERMISSION_VALUES, 'unknown'),
      },
      download,
    }
  }

  /**
   * Off macOS the on-device engine is whisper.cpp: the one Windows builds ship,
   * or one the user installed. Its model is a file on disk, so there is
   * nothing to download and no permission to ask for.
   */
  private deviceWhisperStatus(language?: string): AppleLocalStatus {
    const whisper = this.whisperDetector()
    if (!whisper.available) {
      return this.unavailable(
        this.platform === 'win32'
          ? `Roo’s on-device speech engine is missing from this build: ${whisper.reason ?? 'whisper.cpp wasn’t found.'}`
          : LOCAL_UNSUPPORTED_OS_MESSAGE,
      )
    }
    return {
      available: true,
      engine: 'whisper',
      locale: language ?? null,
      ...(language && { requestedLocale: language }),
      modelStatus: 'installed',
      installedLocales: [],
      permission: { required: false, status: 'authorized' },
      download: { state: 'idle' },
    }
  }

  /**
   * Starts the model download for a language (or asks for the Speech
   * Recognition grant on the SFSpeechRecognizer engine) and returns at once;
   * progress shows in `status`. A second call while one runs joins it.
   */
  prepare(languageInput?: string): DownloadState {
    const language = safeLanguageTag(languageInput)
    if (this.platform !== 'darwin') {
      throw new LocalTranscriptionError(
        'unsupported_os',
        LOCAL_UNSUPPORTED_OS_MESSAGE,
      )
    }
    const helper = this.helper()
    if (!helper) {
      throw new LocalTranscriptionError(
        'helper_missing',
        'Roo’s on-device speech helper (roo-transcribe) is missing from this build.',
      )
    }
    const key = this.downloadKey(language)
    const current = this.downloads.get(key)
    if (current?.state === 'downloading') return current

    const state: DownloadState = {
      state: 'downloading',
      ...(language && { locale: language }),
    }
    this.downloads.set(key, state)
    const args = ['prepare', ...(language ? ['--locale', language] : [])]
    void this.runHelper(helper, args, {
      onLine: (line) => {
        if (line.event === 'progress' && typeof line.fraction === 'number') {
          state.fraction = line.fraction
          if (typeof line.locale === 'string') state.locale = line.locale
        }
      },
    })
      .then(({ exitCode, result }) => {
        if (exitCode === 0 && result && typeof result.error !== 'string') {
          this.downloads.set(key, {
            state: 'done',
            locale:
              typeof result.locale === 'string' ? result.locale : state.locale,
            fraction: 1,
          })
          return
        }
        this.downloads.set(key, {
          state: 'failed',
          locale: state.locale,
          error:
            typeof result?.error === 'string'
              ? result.error
              : `The speech model download stopped (exit ${exitCode}).`,
        })
      })
      .catch((error: unknown) => {
        this.downloads.set(key, {
          state: 'failed',
          locale: state.locale,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return state
  }

  async transcribe(input: {
    engine: LocalEngine
    audio: Uint8Array
    mediaType: string
    language?: string
    /** Ask for per-word timings (Apple's engines only). */
    words?: boolean
    signal?: AbortSignal
  }): Promise<{
    text: string
    engine: string
    locale: string | null
    words?: WordTiming[]
  }> {
    const extension = localAudioExtension(input.mediaType)
    if (!extension) {
      throw new LocalTranscriptionError(
        'unsupported_format',
        `Local transcription needs WAV audio, but the recording is ${input.mediaType || 'of an unknown type'}. Reload Roo so its voice input sends WAV.`,
      )
    }
    const language = safeLanguageTag(input.language)
    // Off macOS, "on-device" is whisper.cpp (see deviceWhisperStatus).
    if (input.engine === 'apple' && this.platform !== 'darwin') {
      const device = this.deviceWhisperStatus(language)
      if (!device.available) {
        throw new LocalTranscriptionError(
          this.platform === 'win32' ? 'helper_missing' : 'unsupported_os',
          device.reason ?? LOCAL_UNSUPPORTED_OS_MESSAGE,
        )
      }
    }
    const command =
      input.engine === 'apple' && this.platform === 'darwin'
        ? this.appleCommand(language, input.words === true)
        : this.whisperCommand(language)

    if (this.platform === 'win32') {
      return command.parse(
        await this.runHelper(command.binary, command.args, {
          signal: input.signal,
          cwd: command.cwd,
          stdin: input.audio,
        }),
      )
    }

    const dir = await makeTemporaryFolder('voice')
    const file = join(dir, `speech.${extension}`)
    try {
      await writeFile(file, input.audio)
      const run = await this.runHelper(
        command.binary,
        [...command.args, file],
        {
          signal: input.signal,
        },
      )
      return command.parse(run)
    } finally {
      // The recording is the user's voice: never leave it on disk.
      await rm(dir, { recursive: true, force: true })
    }
  }

  private requireHelper(): string {
    if (this.platform !== 'darwin') {
      throw new LocalTranscriptionError(
        'unsupported_os',
        LOCAL_UNSUPPORTED_OS_MESSAGE,
      )
    }
    const binary = this.helper()
    if (!binary) {
      throw new LocalTranscriptionError(
        'helper_missing',
        'Roo’s on-device speech helper (roo-transcribe) is missing from this build.',
      )
    }
    return binary
  }

  /**
   * Decodes any audio AVFoundation reads (WAV, AIFF, CAF, M4A, MP3, AAC, the
   * audio of MP4/MOV) into 16-bit WAV, or encodes it as AAC in M4A, with the
   * roo-transcribe helper. Nothing leaves the machine.
   */
  async convertAudio(input: {
    input: string
    output: string
    format: 'wav' | 'm4a'
    from?: number
    to?: number
    sampleRate?: number
    channels?: number
    signal?: AbortSignal
  }): Promise<AudioConversion> {
    const binary = this.requireHelper()
    const seconds = (value: number) => String(Math.max(0, value))
    const run = await this.runHelper(
      binary,
      [
        'convert',
        '--format',
        input.format,
        ...(input.from !== undefined ? ['--from', seconds(input.from)] : []),
        ...(input.to !== undefined ? ['--to', seconds(input.to)] : []),
        ...(input.sampleRate ? ['--rate', String(input.sampleRate)] : []),
        ...(input.channels ? ['--channels', String(input.channels)] : []),
        input.input,
        input.output,
      ],
      { signal: input.signal },
    )
    const out = run.result
    if (run.exitCode !== 0 || !out || typeof out.path !== 'string') {
      throw helperFailure(run, 'Audio conversion')
    }
    const sourceDuration = finiteNumber(out.sourceDuration)
    return {
      path: out.path,
      format: out.format === 'm4a' ? 'm4a' : 'wav',
      duration: finiteNumber(out.duration) ?? 0,
      sampleRate: finiteNumber(out.sampleRate) ?? 0,
      channels: finiteNumber(out.channels) ?? 1,
      bytes: finiteNumber(out.bytes) ?? 0,
      ...(sourceDuration !== undefined && { sourceDuration }),
    }
  }

  /**
   * Translates texts with Apple's on-device Translation framework, using only
   * language pairs already downloaded on this Mac (code `not_installed`
   * otherwise; nothing is downloaded and nothing leaves the machine).
   */
  async translate(input: {
    texts: string[]
    to: string
    from?: string
    signal?: AbortSignal
  }): Promise<TranslationResult> {
    const target = safeLanguageTag(input.to)
    if (!target) {
      throw new LocalHelperError(
        'unsupported',
        `Unknown language "${input.to}".`,
      )
    }
    const source = safeLanguageTag(input.from)
    const binary = this.requireHelper()
    const dir = await makeTemporaryFolder('translate')
    const file = join(dir, 'texts.json')
    try {
      await writeFile(file, JSON.stringify({ texts: input.texts }), {
        mode: 0o600,
      })
      const run = await this.runHelper(
        binary,
        [
          'translate',
          '--to',
          target,
          ...(source ? ['--from', source] : []),
          file,
        ],
        { signal: input.signal },
      )
      const out = run.result
      const texts = Array.isArray(out?.texts)
        ? out.texts.filter((text): text is string => typeof text === 'string')
        : undefined
      if (run.exitCode !== 0 || !texts || texts.length !== input.texts.length) {
        throw helperFailure(run, 'Translation')
      }
      return {
        texts,
        source: typeof out?.source === 'string' ? out.source : (source ?? ''),
        target: typeof out?.target === 'string' ? out.target : target,
        engine:
          typeof out?.engine === 'string' ? out.engine : 'apple-translation',
        ...(out?.unchanged === true && { unchanged: true }),
      }
    } finally {
      // The texts are what someone said: never leave them on disk.
      await rm(dir, { recursive: true, force: true })
    }
  }

  private appleCommand(language?: string, words = false) {
    const binary = this.requireHelper()
    return {
      binary,
      cwd: undefined,
      args: [
        'transcribe',
        ...(language ? ['--locale', language] : []),
        ...(words ? ['--words'] : []),
      ],
      parse: ({ exitCode, result }: HelperRun) => {
        if (exitCode === 0 && typeof result?.text === 'string') {
          return {
            text: result.text.trim(),
            engine:
              typeof result.engine === 'string'
                ? result.engine
                : 'speech-analyzer',
            locale: typeof result.locale === 'string' ? result.locale : null,
            ...(words && { words: parseWordTimings(result.words) }),
          }
        }
        const helperCode =
          typeof result?.code === 'string' ? result.code : 'failed'
        const code = HELPER_CODES[helperCode] ?? 'local_error'
        if (code === 'model_not_installed' && result?.engine === 'sf-speech') {
          throw new LocalTranscriptionError(
            'locale_unsupported',
            dictationModelMessage(
              typeof result.locale === 'string' ? result.locale : language,
            ),
          )
        }
        if (code === 'model_not_installed') {
          // Start the one-time download now so the next try works.
          const download = this.prepare(language)
          const locale =
            typeof result?.locale === 'string'
              ? result.locale
              : (download.locale ?? 'your language')
          throw new LocalTranscriptionError(
            code,
            `Downloading the on-device speech model for ${locale} (one time). Try again when Settings → Voice shows it installed.`,
          )
        }
        throw new LocalTranscriptionError(
          code,
          typeof result?.error === 'string'
            ? result.error
            : `On-device transcription failed (exit ${exitCode}).`,
        )
      },
    }
  }

  private whisperCommand(language?: string) {
    const whisper = this.whisperDetector()
    if (!whisper.available || !whisper.binary || !whisper.model) {
      throw new LocalTranscriptionError(
        'whisper_missing',
        whisper.reason ?? 'whisper.cpp isn’t available.',
      )
    }
    const iso = isoLanguage(language)
    if (iso && iso !== 'en' && isEnglishOnlyWhisperModel(whisper.model)) {
      throw new LocalTranscriptionError(
        'local_error',
        `The whisper.cpp model ${basename(whisper.model)} only handles English, so it cannot transcribe ${iso}. Download a multilingual model such as ggml-base.bin into ~/.cache/whisper.cpp, or set WHISPER_CPP_MODEL.`,
      )
    }
    // -nt: no timestamps, -np: no progress prints, so stdout is the text.
    const options = ['-nt', '-np', '-l', whisperLanguage(iso)]
    // whisper-cli.exe can't open a path with accented or non-Latin letters (a
    // Windows user name is enough), so it is given none: it runs in the model's
    // folder and reads the audio from stdin (`-f -`). That mutes stdout unless
    // an output name is set, so `-of` names a file that is never written.
    const windows = this.platform === 'win32'
    return {
      binary: whisper.binary,
      args: windows
        ? [
            '-m',
            win32.basename(whisper.model),
            ...options,
            '-of',
            'speech',
            '-f',
            '-',
          ]
        : ['-m', whisper.model, ...options, '-f'],
      cwd: windows ? win32.dirname(whisper.model) : undefined,
      parse: ({ exitCode, stdout }: HelperRun) => {
        if (exitCode !== 0) {
          throw new LocalTranscriptionError(
            'local_error',
            `whisper.cpp couldn’t transcribe the recording (exit ${exitCode}).`,
          )
        }
        return {
          text: stdout.replace(/\s+/g, ' ').trim(),
          engine: 'whisper.cpp',
          locale: iso ?? null,
        }
      },
    }
  }
}
