import { toast } from 'sonner'
import { leftChatError, VoiceError, type VoiceSession } from './engines/types'
import { isAbort, reportNoWords, reportVoiceError } from './voiceNotices'

/** A dictation, from its first word until its words are in a composer. */
export interface Dictation {
  /** Counts up, so that dictations can be put in the order spoken. */
  id: number
  /** Null when the microphone could not be opened. */
  session: Promise<VoiceSession | null>
  /** The chat that was open when the user began to speak. */
  spokenIn: string | null
}

export interface TranscriptInfo {
  /** True for hold-to-talk, when the words may be sent by themselves. */
  hold: boolean
  spokenIn: string | null
}

type Composer = (text: string, info: TranscriptInfo) => void

/** How long a finished dictation waits for an earlier one that hangs. */
const DEFAULT_ORDER_WAIT_MS = 60_000

/**
 * The dictations that have ended and are not in a composer yet: being written
 * down, or kept because that failed. In memory only.
 *
 * This lives longer than the composer. Opening the history takes the composer
 * away, but not the chat: the words wait here for the way back.
 */
export class Dictations {
  constructor(private readonly orderWaitMs = DEFAULT_ORDER_WAIT_MS) {}

  private composer: Composer | null = null
  /** Words that were finished while no composer was shown. */
  private waiting: { text: string; spokenIn: string | null }[] = []
  private sending = new Set<Dictation>()
  /** Recordings that could not be written down, oldest first. */
  private kept: Dictation[] = []
  /** When each dictation being written down has taken its turn, by id. */
  private order = new Map<
    number,
    { done: Promise<void>; release: () => void }
  >()
  private noticeId: string | null = null
  private notices = 0
  private openChat: string | null = null
  /** How often a chat was left. */
  private departures = 0
  private listeners = new Set<() => void>()

  /** Connects the composer that is shown. Returns how to disconnect it. */
  attach(composer: Composer): () => void {
    this.composer = composer
    // Finished some time ago, so they are not sent by themselves any more.
    for (const { text, spokenIn } of this.waiting.splice(0)) {
      composer(text, { hold: false, spokenIn })
    }
    return () => {
      if (this.composer === composer) this.composer = null
    }
  }

  /**
   * Another chat was opened, or none (null). The part of a recording that is
   * on its way is finished; nothing more is sent until the user asks for it.
   */
  chatOpened(id: string | null): void {
    if (id === this.openChat) return
    this.openChat = id
    this.departures++
    for (const { session } of this.sending) {
      void session.then((each) => each?.pause?.()).catch(() => {})
    }
  }

  /** Writes down a dictation the user has ended. */
  async finish(dictation: Dictation, hold: boolean): Promise<void> {
    this.sending.add(dictation)
    this.changed()
    const release = this.trackOrder(dictation.id)
    try {
      let session: VoiceSession | null
      try {
        session = await dictation.session
      } catch (error) {
        this.failed([dictation], null, error)
        return
      }
      let text: string | undefined
      let error: unknown
      let stopped = true
      try {
        text = await session?.stop()
      } catch (caught) {
        error = caught
        stopped = false
      }
      if (!stopped) {
        this.failed([dictation], session, error)
        return
      }
      // Dictations may be written down at the same time, but their words
      // belong in the order they were spoken.
      await this.waitForEarlier(dictation.id)
      this.deliver(dictation, session, text, hold)
    } finally {
      this.sending.delete(dictation)
      release()
      this.changed()
    }
  }

  private trackOrder(id: number): () => void {
    let release = () => {}
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    this.order.set(id, { done, release })
    return () => {
      const entry = this.order.get(id)
      if (!entry) return
      this.order.delete(id)
      entry.release()
    }
  }

  private releaseOrder(id: number): void {
    const entry = this.order.get(id)
    if (!entry) return
    this.order.delete(id)
    entry.release()
  }

  private async waitForEarlier(id: number): Promise<void> {
    const earlier = [...this.order.entries()]
      .filter(([other]) => other < id)
      .map(([, entry]) => entry.done)
    if (earlier.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(earlier),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.orderWaitMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * The composer went away while the user was still speaking. The microphone
   * is let go. What was said counts while its chat is open.
   */
  async composerClosed(
    dictation: Dictation,
    chatId: string | null,
  ): Promise<void> {
    // The chat may be left in the same go, before this or after it.
    await Promise.resolve()
    if (chatId !== null && chatId === this.openChat) {
      await this.finish(dictation, false)
    } else {
      this.releaseOrder(dictation.id)
      cancel(dictation)
    }
  }

  /** Throws everything away. */
  discardAll(): void {
    const all = [...this.sending, ...this.kept]
    this.sending.clear()
    this.kept = []
    this.waiting = []
    for (const entry of this.order.values()) entry.release()
    this.order.clear()
    all.forEach(cancel)
    this.closeNotice()
    this.changed()
  }

  /** Whether a dictation is being written down. For useSyncExternalStore. */
  isTranscribing = (): boolean => this.sending.size > 0

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    for (const listener of this.listeners) listener()
  }

  private async retryKept(): Promise<void> {
    const recordings = this.kept
    this.kept = []
    const { departures } = this
    for (const recording of recordings) this.sending.add(recording)
    this.changed()
    for (const [index, recording] of recordings.entries()) {
      // Thrown away meanwhile.
      if (!this.sending.has(recording)) continue
      const session = await recording.session
      let goOn = true
      try {
        if (this.departures !== departures) throw leftChatError()
        const text = await session?.retry?.()
        // Not a release of the key, so it is never sent by itself.
        this.deliver(recording, session, text, false)
      } catch (error) {
        goOn = this.failed(recordings.slice(index), session, error)
      }
      if (!goOn) break
      this.sending.delete(recording)
    }
    for (const recording of recordings) this.sending.delete(recording)
    this.changed()
  }

  /** Hands over a finished transcript, or says that there were no words. */
  private deliver(
    dictation: Dictation,
    session: VoiceSession | null,
    text: string | undefined,
    hold: boolean,
  ): void {
    if (!session || !this.sending.has(dictation)) return
    const { spokenIn } = dictation
    if (!text) reportNoWords(session.retry ? 'recorder' : 'browser')
    else if (this.composer) this.composer(text, { hold, spokenIn })
    else this.waiting.push({ text, spokenIn })
  }

  /**
   * The first of `recordings` could not be written down. Keeps them all if
   * trying again can help. If not, only that one is let go: returns true.
   */
  private failed(
    recordings: Dictation[],
    session: VoiceSession | null,
    error: unknown,
  ): boolean {
    const mine = recordings.filter((each) => this.sending.has(each))
    if (mine.length === 0) return false
    const silent = error instanceof VoiceError && error.code === 'mic-silent'
    if (!session?.retry || silent || isAbort(error)) {
      session?.cancel()
      reportVoiceError(error)
      return true
    }
    this.kept = [...this.kept, ...mine].sort((a, b) => a.id - b.id)
    this.closeNotice()
    // Its own id: other voice notices must not replace the only way back to
    // the recordings, nor may the last notice take this one along as it closes.
    const id = `voice-kept-${++this.notices}`
    this.noticeId = id
    reportVoiceError(error, {
      id,
      count: this.kept.length,
      retry: () => {
        if (this.noticeId !== id) return
        this.noticeId = null
        void this.retryKept()
      },
      discard: () => {
        if (this.noticeId !== id) return
        this.noticeId = null
        this.kept.splice(0).forEach(cancel)
      },
    })
    return false
  }

  private closeNotice(): void {
    const id = this.noticeId
    // Forgotten first: closing it also reports it as dismissed.
    this.noticeId = null
    if (id) toast.dismiss(id)
  }
}

/** Lets go of a dictation, its sound included. */
function cancel({ session }: Dictation): void {
  void session.then((each) => each?.cancel()).catch(() => {})
}

/** The dictations of the chat in this window. */
export const chatDictations = new Dictations()

// Closing the panel lets go of the sound at once.
globalThis.addEventListener?.('pagehide', () => chatDictations.discardAll())
