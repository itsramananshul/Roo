import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
} from 'bun:test'
import { parseHTML } from 'linkedom'
import {
  type RecorderOptions,
  VoiceError,
  type VoiceSession,
} from './engines/types'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

interface Notice {
  message: string
  id: string
  duration: number
  action?: { label: string; onClick: (event: Event) => void }
  cancel?: { label: string; onClick: (event: Event) => void }
  onDismiss?: () => void
}
/** Open notices; closing one reports it as dismissed, like the real ones. */
const notices = new Map<string, Notice>()
const show = (message: string, options: Omit<Notice, 'message'>) => {
  notices.set(options.id, { ...options, message })
}
const close = (id: string) => {
  const notice = notices.get(id)
  notices.delete(id)
  notice?.onDismiss?.()
}
mock.module('sonner', () => ({
  toast: { error: show, info: show, dismiss: close },
}))
/** The settings of now; a test may change them. */
const settings = {
  engine: 'provider',
  providerId: 'one-provider',
  model: '',
  shortcut: ['AltRight'],
  shortcutEnabled: true,
}
mock.module('./voiceSettings', () => ({
  DEFAULT_VOICE_SETTINGS: settings,
  isMacPlatform: () => true,
  localEngineLabel: () => 'This Mac',
  readVoiceSettings: async () => settings,
  resolveVoiceEngine: () => 'provider',
  resolveVoiceLanguage: () => 'en',
  voiceSettingsStorage: { watch: () => () => {} },
  withVoiceDefaults: () => settings,
}))
mock.module('@/lib/browser/panelTab', () => ({
  resolvePanelTabId: async () => 1,
}))
mock.module('./pushToTalkSignal', () => ({
  PENDING_PRESS_MAX_AGE_MS: 0,
  pushToTalkSignalStorage: {
    watch: () => () => {},
    getValue: async () => null,
  },
}))
mock.module('./micPermission', () => ({
  openMicPermissionPage: () => {},
  openMicSiteSettings: () => {},
  queryMicPermission: async () => 'granted',
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))

/** What the next recordings hear, and whether transcribing works. */
let sounds: string[] = []
let failure: Error | null = null
/** The sounds sent, and the ones let go. */
let sent: string[] = []
let gone: string[] = []
/** Set by a test to decide when, or how, a sound is written down. */
let writeDown: (sound: string) => Promise<string> | string = (sound) => sound
mock.module('./engines/recorderEngine', () => ({
  createRecorderEngine: (currentOptions: () => Promise<RecorderOptions>) => ({
    start: async (): Promise<VoiceSession> => {
      const sound = sounds.shift() ?? ''
      const transcribe = async () => {
        const { providerId } = await currentOptions()
        sent.push(`${sound} to ${providerId}`)
        if (failure) throw failure
        return writeDown(sound)
      }
      return {
        stop: transcribe,
        retry: transcribe,
        pause: () => paused.push(sound),
        cancel: () => gone.push(sound),
      }
    },
  }),
}))
let paused: string[] = []

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { chatDictations, Dictations } = await import('./dictations')
const { usePushToTalk } = await import('./usePushToTalk')

let voice: ReturnType<typeof usePushToTalk>
let inserted: { text: string; hold: boolean }[] = []
function Mic() {
  voice = usePushToTalk({
    chatId: 'chat',
    onTranscript: (text, { hold }) => inserted.push({ text, hold }),
  })
  return null
}

let root: ReturnType<typeof createRoot>
const openComposer = async () => {
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(Mic)))
}
/** As when the history is opened: the chat stays, its composer goes. */
const closeComposer = () => act(async () => root.unmount())
/** Lets a test finish writing down each sound itself, when it wants to. */
const byHand = () => {
  const finish: Record<string, (error?: Error) => Promise<void>> = {}
  writeDown = (sound) =>
    new Promise((resolve, reject) => {
      finish[sound] = (error) =>
        act(async () => (error ? reject(error) : resolve(sound)))
    })
  return finish
}
const press = () =>
  act(async () => {
    voice.pointerDown()
    voice.pointerUp()
  })
const dictate = async (sound: string) => {
  sounds = [sound]
  await press()
  await press()
}
const texts = () => inserted.map(({ text }) => text)
const kept = () => [...notices.values()].filter((n) => n.duration === Infinity)
/** Clicks a button of a notice, which closes unless the click says no. */
const click = async (notice: Notice | undefined, label: string) => {
  const button = [notice?.action, notice?.cancel].find(
    (candidate) => candidate?.label === label,
  )
  if (!notice || !button) throw new Error(`No button “${label}”`)
  const event = new Event('click', { cancelable: true })
  await act(async () => button.onClick(event))
  if (!event.defaultPrevented) notices.delete(notice.id)
}
const unreachable = () => new VoiceError('server-unreachable', 'No server.')

beforeEach(async () => {
  notices.clear()
  inserted = []
  sent = []
  gone = []
  paused = []
  failure = null
  writeDown = (sound) => sound
  settings.engine = 'provider'
  settings.providerId = 'one-provider'
  chatDictations.chatOpened('chat')
  await openComposer()
})
afterEach(async () => {
  await closeComposer()
  chatDictations.discardAll()
})

describe('a dictation that could not be transcribed', () => {
  it('stays until trying again gives its words', async () => {
    failure = unreachable()
    await dictate('one')
    expect(kept()).toHaveLength(1)
    expect(kept()[0]?.message).toStartWith('No server.')
    await click(kept()[0], 'Try again')
    expect(kept()).toHaveLength(1)
    expect(inserted).toEqual([])
    failure = null
    await click(kept()[0], 'Try again')
    // Not `hold`: words that come late are not sent on their own.
    expect(inserted).toEqual([{ text: 'one', hold: false }])
    expect(kept()).toEqual([])
  })

  it('is gone when the notice is closed', async () => {
    failure = unreachable()
    await dictate('one')
    await act(async () => close(kept()[0]?.id ?? ''))
    failure = null
    await dictate('two')
    expect(inserted.map(({ text }) => text)).toEqual(['two'])
    expect(kept()).toEqual([])
  })

  it('stays while the next dictation works beside it', async () => {
    failure = unreachable()
    await dictate('one')
    failure = null
    await dictate('two')
    expect(texts()).toEqual(['two'])
    expect(kept()).toHaveLength(1)
    expect(gone).toEqual([])
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['two', 'one'])
    expect(kept()).toEqual([])
  })

  it('shares one notice with the next one that fails, in order', async () => {
    const finish = byHand()
    await dictate('one')
    await dictate('two')
    await finish.two?.(unreachable())
    expect(kept()[0]?.message).toEndWith(
      'Your recording is kept until you close this.',
    )
    await finish.one?.(unreachable())
    expect(kept()).toHaveLength(1)
    expect(kept()[0]?.message).toEndWith(
      'Your 2 recordings are kept until you close this.',
    )
    writeDown = (sound) => sound
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['one', 'two'])
    expect(kept()).toEqual([])
  })

  it('survives a dictation in which nothing was heard', async () => {
    failure = unreachable()
    await dictate('one')
    failure = null
    await dictate('')
    await click(kept()[0], 'Try again')
    expect(inserted.map(({ text }) => text)).toEqual(['one'])
  })

  it('still offers trying again after opening the settings', async () => {
    failure = new VoiceError('no-provider', 'None.', 'open-voice-settings')
    const create = mock(async () => {})
    Object.assign(globalThis, {
      chrome: { tabs: { create }, runtime: { getURL: (url: string) => url } },
    })
    await dictate('one')
    await click(kept()[0], 'Voice settings')
    expect(create).toHaveBeenCalledTimes(1)
    failure = null
    await click(kept()[0], 'Try again')
    expect(inserted.map(({ text }) => text)).toEqual(['one'])
  })

  it('is not kept when it holds only silence', async () => {
    failure = new VoiceError('mic-silent', 'Silence.')
    await dictate('one')
    expect(notices.size).toBe(1)
    expect(kept()).toEqual([])
  })

  it('lets go of the sound when the notice is closed', async () => {
    failure = unreachable()
    await dictate('one')
    await dictate('two')
    await act(async () => close(kept()[0]?.id ?? ''))
    expect(gone).toEqual(['one', 'two'])
  })

  it('does not hold up the next one when it turns out silent', async () => {
    failure = unreachable()
    await dictate('one')
    await dictate('two')
    failure = null
    writeDown = (sound) => {
      if (sound === 'one') throw new VoiceError('mic-silent', 'Silence.')
      return sound
    }
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['two'])
    expect(kept()).toEqual([])
    expect([...notices.values()].map(({ message }) => message)).toEqual([
      'Silence.',
    ])
    expect(gone).toEqual(['one'])
  })

  it('goes to the provider chosen now, not to the one before', async () => {
    failure = unreachable()
    await dictate('one')
    settings.providerId = 'another-provider'
    failure = null
    await click(kept()[0], 'Try again')
    expect(sent).toEqual(['one to one-provider', 'one to another-provider'])
  })

  it('goes nowhere while the browser’s engine is chosen', async () => {
    failure = unreachable()
    await dictate('one')
    settings.engine = 'browser'
    failure = null
    await click(kept()[0], 'Try again')
    expect(sent).toEqual(['one to one-provider'])
    expect(kept()[0]?.message).toStartWith(
      'The browser’s speech engine is chosen now. It can’t read recordings',
    )
    settings.engine = 'provider'
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['one'])
  })

  it('is let go when the panel closes', async () => {
    failure = unreachable()
    await dictate('one')
    await act(async () => chatDictations.discardAll())
    expect(kept()).toEqual([])
    expect(gone).toEqual(['one'])
  })
})

describe('two dictations in a row', () => {
  it('land in the order they were spoken', async () => {
    const finish = byHand()
    await dictate('first')
    await dictate('second')
    await finish.second?.()
    expect(texts()).toEqual([])
    await finish.first?.()
    expect(texts()).toEqual(['first', 'second'])
  })

  it('does not wait for ever for an earlier one that hangs', async () => {
    const dictations = new Dictations(20)
    const words: string[] = []
    dictations.attach((text) => words.push(text))
    let openFirst!: (session: VoiceSession) => void
    const first = {
      id: 1,
      session: new Promise<VoiceSession>((resolve) => {
        openFirst = resolve
      }),
      spokenIn: 'chat',
    }
    const second = {
      id: 2,
      session: Promise.resolve<VoiceSession>({
        stop: async () => 'later',
        cancel: () => {},
      }),
      spokenIn: 'chat',
    }
    const firstDone = dictations.finish(first, false)
    await dictations.finish(second, false)
    expect(words).toEqual(['later'])
    openFirst({
      stop: async () => 'earlier',
      cancel: () => {},
    })
    await firstDone
    expect(words).toEqual(['later', 'earlier'])
  })
})

describe('opening the history', () => {
  it('keeps the recording and its notice', async () => {
    failure = unreachable()
    await dictate('one')
    await closeComposer()
    expect(kept()).toHaveLength(1)
    failure = null
    await openComposer()
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['one'])
  })

  it('does not lose words that are still being written down', async () => {
    const finish = byHand()
    await dictate('one')
    await closeComposer()
    await finish.one?.()
    expect(texts()).toEqual([])
    await openComposer()
    expect(inserted).toEqual([{ text: 'one', hold: false }])
    await closeComposer()
    await openComposer()
    expect(texts()).toEqual(['one'])
  })

  it('keeps a recording that fails meanwhile', async () => {
    const finish = byHand()
    await dictate('one')
    await closeComposer()
    await finish.one?.(unreachable())
    expect(kept()).toHaveLength(1)
  })

  it('counts what was said until then', async () => {
    sounds = ['one']
    await press()
    await closeComposer()
    await openComposer()
    expect(texts()).toEqual(['one'])
  })
})

describe('the talk key', () => {
  const key = (type: string, code: string) =>
    act(async () => {
      window.dispatchEvent(
        Object.assign(new dom.window.Event(type), {
          code,
          altKey: type === 'keydown' || code !== 'AltRight',
        }) as unknown as Event,
      )
    })
  const holdKey = async (sound: string) => {
    sounds = [sound]
    await key('keydown', 'AltRight')
    // Longer than a tap, which records nothing.
    setSystemTime(Date.now() + 1000)
  }
  afterEach(() => {
    setSystemTime()
  })

  it('keeps a held dictation that failed, and does not send it later', async () => {
    failure = unreachable()
    await holdKey('one')
    await key('keyup', 'AltRight')
    expect(kept()).toHaveLength(1)
    failure = null
    await click(kept()[0], 'Try again')
    expect(inserted).toEqual([{ text: 'one', hold: false }])
  })

  it('leaves a kept recording alone when it is used for typing', async () => {
    failure = unreachable()
    await dictate('one')
    failure = null
    await holdKey('two')
    await key('keydown', 'KeyL')
    await key('keyup', 'AltRight')
    // The typed letter drops only what was recorded with it.
    expect(gone).toEqual(['two'])
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['one'])
  })

  it('keeps what was said when the history opens during a hold', async () => {
    await holdKey('one')
    await closeComposer()
    await openComposer()
    expect(inserted).toEqual([{ text: 'one', hold: false }])
  })
})

describe('leaving the chat', () => {
  it('sends nothing more by itself', async () => {
    failure = unreachable()
    await dictate('one')
    await dictate('two')
    failure = null
    const finish = byHand()
    sent = []
    await click(kept()[0], 'Try again')
    await act(async () => chatDictations.chatOpened('another chat'))
    expect(paused).toEqual(['one', 'two'])
    await finish.one?.()
    // What was on its way arrives; the rest waits for the user.
    expect(texts()).toEqual(['one'])
    expect(sent).toEqual(['one to one-provider'])
    expect(kept()[0]?.message).toBe(
      'You left the chat before all of your recording was written down. Your recording is kept until you close this.',
    )
    writeDown = (sound) => sound
    await click(kept()[0], 'Try again')
    expect(texts()).toEqual(['one', 'two'])
  })

  it('throws away what is still being said', async () => {
    sounds = ['one']
    await press()
    // The composer and the chat go in one go, in either order.
    await act(async () => {
      root.unmount()
      chatDictations.chatOpened(null)
    })
    expect(sent).toEqual([])
    expect(gone).toEqual(['one'])
  })
})
