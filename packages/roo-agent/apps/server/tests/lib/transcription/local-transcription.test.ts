import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createTranscribeRoutes } from '../../../src/api/routes/transcribe'
import {
  detectWhisper,
  type HelperLine,
  type HelperRunner,
  LocalTranscriptionService,
  localAudioExtension,
  resolveAppleHelper,
  safeLanguageTag,
} from '../../../src/lib/transcription/local-transcription'

const HELPER = '/res/bin/roo-transcribe'

interface Call {
  binary: string
  args: string[]
  audio?: string
}

/** A fake roo-transcribe: answers per command, records what it was given. */
function fakeRunner(
  answers: Record<string, HelperLine | HelperLine[]>,
  exitCodes: Record<string, number> = {},
) {
  const calls: Call[] = []
  const runner: HelperRunner = async (binary, args, options) => {
    const command = args[0] ?? ''
    const call: Call = { binary, args }
    const file = args.at(-1)
    if (file?.includes('roo-voice-')) {
      call.audio = (await readFile(file)).toString('latin1')
    }
    calls.push(call)
    const answer = answers[command] ?? answers['*'] ?? {}
    const lines = Array.isArray(answer) ? answer : [answer]
    for (const line of lines) options?.onLine?.(line)
    return {
      exitCode: exitCodes[command] ?? 0,
      result: lines.at(-1) ?? null,
      stdout: lines.map((line) => JSON.stringify(line)).join('\n'),
    }
  }
  return { runner, calls }
}

const NO_WHISPER = () => ({
  available: false,
  binary: null,
  model: null,
  reason: 'not installed',
})

function service(
  answers: Record<string, HelperLine | HelperLine[]>,
  options: {
    platform?: NodeJS.Platform
    helperPath?: string | null
    exitCodes?: Record<string, number>
  } = {},
) {
  const { runner, calls } = fakeRunner(answers, options.exitCodes)
  const local = new LocalTranscriptionService({
    platform: options.platform ?? 'darwin',
    runHelper: runner,
    helperPath: options.helperPath === undefined ? HELPER : options.helperPath,
    detectWhisper: NO_WHISPER,
  })
  return { local, calls }
}

const READY_STATUS: HelperLine = {
  available: true,
  engine: 'speech-analyzer',
  locale: 'en-US',
  requestedLocale: 'en-US',
  modelStatus: 'installed',
  installedLocales: ['en-US', 'en-GB'],
  authorization: 'not-determined',
  authorizationRequired: false,
}

function wav(): File {
  return new File([new Uint8Array([82, 73, 70, 70, 1, 2])], 'speech.wav', {
    type: 'audio/wav',
  })
}

function form(fields: Record<string, string>, audio: File = wav()) {
  const data = new FormData()
  data.append('audio', audio)
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  return { method: 'POST', body: data }
}

describe('LocalTranscriptionService.status', () => {
  it('reports the helper’s view of this Mac', async () => {
    const { local, calls } = service({ status: READY_STATUS })
    const status = await local.status('en-US')
    expect(calls[0]?.args).toEqual(['status', '--locale', 'en-US'])
    expect(status.apple).toMatchObject({
      available: true,
      engine: 'speech-analyzer',
      locale: 'en-US',
      modelStatus: 'installed',
      installedLocales: ['en-US', 'en-GB'],
      permission: { required: false, status: 'not-determined' },
      download: { state: 'idle' },
    })
  })

  it('says local transcription is unavailable off macOS', async () => {
    const { local, calls } = service({}, { platform: 'linux' })
    const status = await local.status()
    expect(status.apple.available).toBe(false)
    expect(status.apple.reason).toBe(
      'Local transcription isn’t available on this OS yet.',
    )
    expect(calls).toHaveLength(0)
  })

  it('says when the helper is missing instead of guessing', async () => {
    const { local } = service({}, { helperPath: null })
    const status = await local.status()
    expect(status.apple.available).toBe(false)
    expect(status.apple.reason).toContain('roo-transcribe')
  })

  it('marks a language without a model as unavailable', async () => {
    const { local } = service({
      status: { ...READY_STATUS, locale: null, modelStatus: 'unsupported' },
    })
    const status = await local.status('xx')
    expect(status.apple.available).toBe(false)
    expect(status.apple.modelStatus).toBe('unsupported')
  })

  it('drops a malformed language tag rather than passing it on', async () => {
    const { local, calls } = service({ status: READY_STATUS })
    await local.status('--engine sf')
    expect(calls[0]?.args).toEqual(['status'])
    expect(safeLanguageTag('de_CH')).toBe('de_CH')
    expect(safeLanguageTag('-x')).toBeUndefined()
  })
})

describe('LocalTranscriptionService.prepare', () => {
  it('downloads once, reports progress, then done', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const calls: string[][] = []
    const runner: HelperRunner = async (_binary, args, options) => {
      calls.push(args)
      if (args[0] === 'status') {
        return {
          exitCode: 0,
          result: { ...READY_STATUS, modelStatus: 'not-installed' },
          stdout: '',
        }
      }
      options?.onLine?.({ event: 'progress', fraction: 0.4, locale: 'en-US' })
      await gate
      const done = { event: 'done', locale: 'en-US', modelStatus: 'installed' }
      options?.onLine?.(done)
      return { exitCode: 0, result: done, stdout: '' }
    }
    const local = new LocalTranscriptionService({
      platform: 'darwin',
      runHelper: runner,
      helperPath: HELPER,
      detectWhisper: NO_WHISPER,
    })

    const first = local.prepare('en-US')
    expect(first).toMatchObject({ state: 'downloading', fraction: 0.4 })
    // A second request joins the running download.
    expect(local.prepare('en-US')).toBe(first)
    const during = await local.status('en-US')
    expect(during.apple.modelStatus).toBe('downloading')
    expect(during.apple.download.fraction).toBe(0.4)

    release()
    await Bun.sleep(0)
    await Bun.sleep(0)
    const after = await local.status('en-US')
    expect(after.apple.download).toMatchObject({ state: 'done', fraction: 1 })
    expect(calls.filter((args) => args[0] === 'prepare')).toHaveLength(1)
  })

  it('keeps the helper’s failure message', async () => {
    const { local } = service(
      {
        prepare: { code: 'download_failed', error: 'No network connection' },
        status: READY_STATUS,
      },
      { exitCodes: { prepare: 1 } },
    )
    local.prepare('en-US')
    await Bun.sleep(0)
    await Bun.sleep(0)
    const status = await local.status('en-US')
    expect(status.apple.download).toMatchObject({
      state: 'failed',
      error: 'No network connection',
    })
  })
})

describe('/transcribe with a local engine', () => {
  it('transcribes WAV on this Mac and deletes the temp file', async () => {
    const { local, calls } = service({
      transcribe: {
        text: ' Hello Roo. ',
        locale: 'en-US',
        engine: 'speech-analyzer',
      },
    })
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request(
      '/',
      form({ engine: 'local', language: 'en-US' }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      text: 'Hello Roo.',
      engine: 'speech-analyzer',
      locale: 'en-US',
    })
    const call = calls[0] as Call
    expect(call.args.slice(0, 3)).toEqual(['transcribe', '--locale', 'en-US'])
    expect(call.args.at(-1)).toEndWith('speech.wav')
    expect(call.audio?.startsWith('RIFF')).toBe(true)
    expect(existsSync(call.args.at(-1) as string)).toBe(false)
  })

  it('refuses WebM, which AVFoundation cannot read', async () => {
    const { local, calls } = service({})
    const routes = createTranscribeRoutes({ local })
    const webm = new File([new Uint8Array([1])], 'clip.webm', {
      type: 'audio/webm;codecs=opus',
    })
    const res = await routes.request('/', form({ engine: 'local' }, webm))
    expect(res.status).toBe(415)
    expect(((await res.json()) as { code: string }).code).toBe(
      'unsupported_format',
    )
    expect(calls).toHaveLength(0)
  })

  it('starts the model download when the model is missing', async () => {
    const { local, calls } = service(
      {
        transcribe: {
          code: 'model_not_installed',
          error: 'not downloaded',
          locale: 'en-US',
        },
        prepare: { event: 'done', locale: 'en-US', modelStatus: 'installed' },
      },
      { exitCodes: { transcribe: 1 } },
    )
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request(
      '/',
      form({ engine: 'local', language: 'en-US' }),
    )
    expect(res.status).toBe(409)
    const body = (await res.json()) as { code: string; error: string }
    expect(body.code).toBe('model_not_installed')
    expect(body.error).toContain('Downloading the on-device speech model')
    expect(calls.map((call) => call.args[0])).toEqual(['transcribe', 'prepare'])
  })

  it('says to turn on Dictation where Roo cannot download the model', async () => {
    const { local, calls } = service(
      {
        status: {
          ...READY_STATUS,
          engine: 'sf-speech',
          locale: 'de-DE',
          modelStatus: 'not-installed',
        },
        transcribe: {
          code: 'model_not_installed',
          engine: 'sf-speech',
          error: 'not installed',
          locale: 'de-DE',
        },
      },
      { exitCodes: { transcribe: 1 } },
    )
    const { apple } = await local.status('de-DE')
    expect(apple.available).toBe(false)
    expect(apple.reason).toContain('Turn on Dictation')

    const routes = createTranscribeRoutes({ local })
    const res = await routes.request(
      '/',
      form({ engine: 'local', language: 'de-DE' }),
    )
    const body = (await res.json()) as { code: string; error: string }
    expect(body.code).toBe('locale_unsupported')
    expect(body.error).toContain('Turn on Dictation')
    expect(calls.map((call) => call.args[0])).toEqual(['status', 'transcribe'])
  })

  it('reports a refused Speech Recognition permission', async () => {
    const { local } = service(
      { transcribe: { code: 'permission_denied', error: 'denied' } },
      { exitCodes: { transcribe: 1 } },
    )
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request('/', form({ engine: 'local' }))
    expect(res.status).toBe(403)
  })

  it('reports the OS limit off macOS', async () => {
    const { local } = service({}, { platform: 'linux' })
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request('/', form({ engine: 'local' }))
    expect(res.status).toBe(501)
    expect(((await res.json()) as { error: string }).error).toBe(
      'Local transcription isn’t available on this OS yet.',
    )
  })

  it('serves status and prepare', async () => {
    const { local } = service({
      status: READY_STATUS,
      prepare: { event: 'done', locale: 'en-US' },
    })
    const routes = createTranscribeRoutes({ local })
    const status = await routes.request('/local/status?language=en-US')
    expect(status.status).toBe(200)
    const body = (await status.json()) as {
      apple: { available: boolean }
      whisper: { available: boolean }
    }
    expect(body.apple.available).toBe(true)
    expect(body.whisper.available).toBe(false)

    const prepare = await routes.request('/local/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'en-US' }),
    })
    expect(prepare.status).toBe(200)
    expect(
      ((await prepare.json()) as { download: { state: string } }).download
        .state,
    ).toBe('downloading')
  })
})

describe('on-device transcription on Windows', () => {
  const BUNDLED = {
    available: true,
    binary: 'C:\\Roo\\resources\\bin\\whisper\\whisper-cli.exe',
    model: 'C:\\Roo\\resources\\models\\whisper\\ggml-base-q5_1.bin',
  }

  function windows(
    detect: () => typeof BUNDLED | ReturnType<typeof NO_WHISPER>,
  ) {
    const calls: {
      binary: string
      args: string[]
      cwd?: string
      stdin?: Uint8Array
    }[] = []
    const local = new LocalTranscriptionService({
      platform: 'win32',
      runHelper: async (binary, args, options) => {
        calls.push({ binary, args, cwd: options?.cwd, stdin: options?.stdin })
        return {
          exitCode: 0,
          result: null,
          stdout: ' Hello from\n Windows. \n',
        }
      },
      helperPath: null,
      detectWhisper: detect,
    })
    return { local, calls }
  }

  it('reports Roo’s whisper.cpp as the on-device engine', async () => {
    const { local, calls } = windows(() => BUNDLED)
    const status = await local.status('en-US')
    expect(status.apple).toMatchObject({
      available: true,
      engine: 'whisper',
      modelStatus: 'installed',
      permission: { required: false },
    })
    expect(calls).toHaveLength(0)
  })

  it('transcribes with it through /transcribe', async () => {
    const { local, calls } = windows(() => BUNDLED)
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request(
      '/',
      form({ engine: 'local', language: 'en-US' }),
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { text: string }).text).toBe(
      'Hello from Windows.',
    )
    expect(calls[0]?.binary).toBe(BUNDLED.binary)
    expect(calls[0]?.args.slice(0, 2)).toEqual(['-m', 'ggml-base-q5_1.bin'])
    expect(calls[0]?.args).toContain('en')
  })

  // whisper-cli exits 0 with no text when it doesn't know the language code.
  it('only passes whisper.cpp language codes it knows', async () => {
    const { local, calls } = windows(() => BUNDLED)
    const codes = ['nb-NO', 'fil', 'zu', 'nn', 'de-DE', undefined]
    for (const language of codes) {
      await local.transcribe({
        engine: 'whisper',
        audio: new Uint8Array([1]),
        mediaType: 'audio/wav',
        language,
      })
    }
    expect(calls.map(({ args }) => args[args.indexOf('-l') + 1])).toEqual([
      'no',
      'tl',
      'auto',
      'nn',
      'de',
      'auto',
    ])
  })

  // whisper-cli.exe can't open a path with accented or non-Latin letters, and
  // a Windows user name puts them in both the install and the temp folder.
  it('never passes whisper.cpp a folder name, which may not be English', async () => {
    const root = 'C:\\Users\\Jürgen 测试\\Roo\\resources'
    const { local, calls } = windows(() => ({
      available: true,
      binary: `${root}\\bin\\whisper\\whisper-cli.exe`,
      model: `${root}\\models\\whisper\\ggml-base-q5_1.bin`,
    }))
    const audio = new Uint8Array([1, 2, 3])
    const result = await local.transcribe({
      engine: 'whisper',
      audio,
      mediaType: 'audio/wav',
    })
    expect(result.text).toBe('Hello from Windows.')
    expect(calls[0]?.args.filter((arg) => /[\\/]/.test(arg))).toEqual([])
    expect(calls[0]?.cwd).toBe(`${root}\\models\\whisper`)
    expect(calls[0]?.stdin).toEqual(audio)
  })

  it('refuses an English-only model for another language instead of treating it as English', async () => {
    const onlyEnglish = {
      ...BUNDLED,
      model: 'C:\\Roo\\resources\\models\\whisper\\ggml-base.en.bin',
    }
    const { local, calls } = windows(() => onlyEnglish)
    await expect(
      local.transcribe({
        engine: 'whisper',
        audio: new Uint8Array([1]),
        mediaType: 'audio/wav',
        language: 'de-DE',
      }),
    ).rejects.toThrow(/only handles English|multilingual/)
    expect(calls).toHaveLength(0)
    const ok = await local.transcribe({
      engine: 'whisper',
      audio: new Uint8Array([1]),
      mediaType: 'audio/wav',
      language: 'en-US',
    })
    expect(ok.text).toBe('Hello from Windows.')
    expect(calls).toHaveLength(1)
  })

  it('says the engine is missing from the build instead of blaming the OS', async () => {
    const { local } = windows(NO_WHISPER)
    const status = await local.status()
    expect(status.apple.available).toBe(false)
    expect(status.apple.reason).toContain('missing from this build')
    const routes = createTranscribeRoutes({ local })
    const res = await routes.request('/', form({ engine: 'local' }))
    expect(((await res.json()) as { error: string }).error).toContain(
      'missing from this build',
    )
  })
})

describe('detectWhisper', () => {
  it('prefers the whisper.cpp in Roo’s resources, with .exe names on Windows', () => {
    const status = detectWhisper({
      env: { PATH: '/usr/bin' },
      home: '/home/me',
      platform: 'win32',
      resourcesDir: '/roo/resources',
      isExecutable: (path) =>
        path === '/roo/resources/bin/whisper/whisper-cli.exe',
      listDir: (dir) =>
        dir === '/roo/resources/models/whisper' ? ['ggml-base-q5_1.bin'] : [],
    })
    expect(status).toEqual({
      available: true,
      binary: '/roo/resources/bin/whisper/whisper-cli.exe',
      model: '/roo/resources/models/whisper/ggml-base-q5_1.bin',
    })
  })

  const exec = (paths: string[]) => (path: string) => paths.includes(path)

  it('finds whisper-cli in Homebrew and the largest ggml model', () => {
    const status = detectWhisper({
      env: { PATH: '/usr/bin' },
      home: '/Users/me',
      isExecutable: exec(['/opt/homebrew/bin/whisper-cli']),
      listDir: (dir) =>
        dir === '/Users/me/.cache/whisper.cpp'
          ? ['ggml-base.en.bin', 'ggml-small.en.bin', 'for-tests-ggml-tiny.bin']
          : [],
    })
    expect(status).toEqual({
      available: true,
      binary: '/opt/homebrew/bin/whisper-cli',
      model: '/Users/me/.cache/whisper.cpp/ggml-small.en.bin',
    })
  })

  it('needs a model as well as the CLI', () => {
    const status = detectWhisper({
      env: { PATH: '/tools' },
      home: '/Users/me',
      isExecutable: exec(['/tools/whisper-cpp']),
      listDir: () => [],
    })
    expect(status.available).toBe(false)
    expect(status.binary).toBe('/tools/whisper-cpp')
    expect(status.reason).toContain('ggml model')
    expect(status.reason).toContain('ggml-base.bin')
    expect(status.reason).not.toContain('ggml-base.en.bin')
  })

  it('keeps Roo’s bundled multilingual model over a larger one in the home folder', () => {
    const status = detectWhisper({
      env: {},
      home: '/home/u',
      resourcesDir: '/res',
      platform: 'win32',
      isExecutable: (path) => path.startsWith('/res'),
      listDir: (dir) =>
        ({
          '/res/models/whisper': ['ggml-base-q5_1.bin'],
          '/home/u/.cache/whisper.cpp': ['ggml-small.en.bin'],
        })[dir] ?? [],
      isFile: () => true,
    })
    expect(status.available).toBe(true)
    expect(status.binary).toBe('/res/bin/whisper/whisper-cli.exe')
    expect(status.model).toBe('/res/models/whisper/ggml-base-q5_1.bin')
  })

  it('prefers a multilingual model in the cache over a bundled English-only one', () => {
    const status = detectWhisper({
      env: {},
      home: '/home/u',
      resourcesDir: '/res',
      platform: 'win32',
      isExecutable: (path) => path.startsWith('/res'),
      listDir: (dir) =>
        ({
          '/res/models/whisper': ['ggml-small.en.bin'],
          '/home/u/.cache/whisper.cpp': ['ggml-base.bin'],
        })[dir] ?? [],
      isFile: () => true,
    })
    expect(status.available).toBe(true)
    expect(status.model).toBe('/home/u/.cache/whisper.cpp/ggml-base.bin')
  })

  it('prefers a multilingual model to an English-only one in the same folders', () => {
    const status = detectWhisper({
      env: { PATH: '/bin' },
      home: '/Users/me',
      isExecutable: exec(['/bin/whisper-cli']),
      listDir: (dir) =>
        dir === '/Users/me/.cache/whisper.cpp'
          ? ['ggml-base.en.bin', 'ggml-base.bin']
          : [],
    })
    expect(status.model).toBe('/Users/me/.cache/whisper.cpp/ggml-base.bin')
  })

  it('reports nothing installed', () => {
    const status = detectWhisper({
      env: { PATH: '' },
      home: '/Users/me',
      isExecutable: () => false,
      listDir: () => [],
    })
    expect(status).toMatchObject({ available: false, binary: null })
  })

  it('honours WHISPER_CPP_MODEL', () => {
    const status = detectWhisper({
      env: { PATH: '/bin', WHISPER_CPP_MODEL: '/m/ggml-large-v3.bin' },
      home: '/Users/me',
      isExecutable: exec(['/bin/whisper-cli']),
      listDir: () => [],
      isFile: (path) => path === '/m/ggml-large-v3.bin',
    })
    expect(status.model).toBe('/m/ggml-large-v3.bin')
  })
})

describe('helpers', () => {
  it('prefers the packaged helper over the dev build', () => {
    const found = resolveAppleHelper({
      resourcesDir: '/res',
      devPath: '/dev/roo-transcribe',
      isExecutable: () => true,
    })
    expect(found).toBe('/res/bin/roo-transcribe')
    expect(
      resolveAppleHelper({
        resourcesDir: '/res',
        devPath: '/dev/roo-transcribe',
        isExecutable: (path) => path === '/dev/roo-transcribe',
      }),
    ).toBe('/dev/roo-transcribe')
  })

  it('maps upload types to files AVFoundation reads', () => {
    expect(localAudioExtension('audio/wav')).toBe('wav')
    expect(localAudioExtension('audio/x-wav')).toBe('wav')
    expect(localAudioExtension('audio/webm;codecs=opus')).toBeUndefined()
  })
})

// End to end on a Mac with the helper built (native/macos/build.sh): a clip
// spoken by `say`, through the real route and the real helper.
const DEV_HELPER = resolve(
  import.meta.dir,
  '../../../native/macos/.build/roo-transcribe',
)
const canRunNative =
  process.platform === 'darwin' &&
  existsSync(DEV_HELPER) &&
  existsSync('/usr/bin/say') &&
  process.env.ROO_SKIP_NATIVE_SPEECH !== '1'

describe.skipIf(!canRunNative)('roo-transcribe on this Mac', () => {
  it('transcribes a spoken sentence through /transcribe', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roo-say-'))
    try {
      const aiff = join(dir, 'test.aiff')
      const wavPath = join(dir, 'test.wav')
      const say = Bun.spawnSync([
        '/usr/bin/say',
        '-o',
        aiff,
        'Roo can transcribe this sentence on my Mac',
      ])
      expect(say.exitCode).toBe(0)
      const convert = Bun.spawnSync([
        '/usr/bin/afconvert',
        '-f',
        'WAVE',
        '-d',
        'LEI16@16000',
        '-c',
        '1',
        aiff,
        wavPath,
      ])
      expect(convert.exitCode).toBe(0)

      const local = new LocalTranscriptionService({
        helperPath: DEV_HELPER,
        detectWhisper: NO_WHISPER,
      })
      const status = await local.status('en-US')
      if (status.apple.modelStatus !== 'installed') {
        // First run on this Mac: fetch the model, as the settings page would.
        local.prepare('en-US')
        for (let i = 0; i < 600; i++) {
          const next = await local.status('en-US')
          if (next.apple.download.state !== 'downloading') break
          await Bun.sleep(500)
        }
      }

      const routes = createTranscribeRoutes({ local })
      const audio = new File([await readFile(wavPath)], 'speech.wav', {
        type: 'audio/wav',
      })
      const res = await routes.request(
        '/',
        form({ engine: 'local', language: 'en-US' }, audio),
      )
      const body = (await res.json()) as { text: string; engine: string }
      console.log(`on-device transcript: ${JSON.stringify(body)}`)
      expect(res.status).toBe(200)
      expect(body.engine).toBe('speech-analyzer')
      expect(body.text.toLowerCase()).toContain(
        'can transcribe this sentence on my mac',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})

// The engine of macOS 13 to 25. Only where Speech Recognition is already
// allowed, so the test never makes macOS ask for it.
const canRunSpeechRecognizer =
  canRunNative &&
  (() => {
    const status = Bun.spawnSync([
      DEV_HELPER,
      'status',
      '--engine',
      'sf',
      '--locale',
      'en-US',
    ])
    const out = JSON.parse(status.stdout.toString() || '{}') as HelperLine
    return out.authorization === 'authorized' && out.modelStatus === 'installed'
  })()

describe.skipIf(!canRunSpeechRecognizer)('SFSpeechRecognizer engine', () => {
  function transcribe(dir: string, spoken: string) {
    const aiff = join(dir, 'test.aiff')
    const wavPath = join(dir, 'test.wav')
    Bun.spawnSync(['/usr/bin/say', '-v', 'Samantha', '-o', aiff, spoken])
    Bun.spawnSync([
      '/usr/bin/afconvert',
      ...['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1'],
      aiff,
      wavPath,
    ])
    const run = Bun.spawnSync([
      DEV_HELPER,
      'transcribe',
      ...['--engine', 'sf', '--locale', 'en-US', '--words'],
      wavPath,
    ])
    return JSON.parse(run.stdout.toString()) as {
      text: string
      words: { text: string }[]
    }
  }

  it('keeps what was said before every pause, once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roo-say-'))
    try {
      const pauses = transcribe(
        dir,
        'Please bring the blue folder. [[slnc 2500]] After lunch we visit the museum. [[slnc 3000]] Then everybody goes home by train.',
      )
      const text = pauses.text.toLowerCase()
      expect(text).toContain('blue folder')
      expect(text).toContain('visit the museum')
      expect(text).toContain('home by train')
      expect(pauses.words.map((word) => word.text).join(' ')).toBe(pauses.text)

      // Silence at the end makes the recognizer repeat the last utterance.
      const trailing = transcribe(
        dir,
        'Please bring the blue folder. [[slnc 2500]] After lunch we visit the museum. [[slnc 6000]]',
      ).text.toLowerCase()
      expect(trailing).toContain('blue folder')
      expect(trailing.split('museum')).toHaveLength(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
