import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { isIncognitoWindow } from '@/lib/browser/incognito'
import { logError } from '@/lib/log-error'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import {
  type AccessModePreference,
  fetchAccessMode,
  newChatMode,
  putAccessMode,
  readAccessModePreference,
  saveAccessModePreference,
  stricterMode,
  unknownChatMode,
  watchAccessModePreference,
  withPick,
} from './chat-access-mode'
import type { ChatAccessMode } from './chat-types'

/**
 * The user's last pick in the access mode menu, on any surface.
 * `onPickedElsewhere` runs when another window saved one.
 */
export function useAccessModePreference(onPickedElsewhere?: () => void) {
  const [preference, setPreference] = useState<AccessModePreference>({})
  const latest = useRef(preference)
  const loading = useRef<Promise<void> | undefined>(undefined)
  const update = useCallback((next: AccessModePreference) => {
    latest.current = next
    setPreference(next)
  }, [])

  /** The stored pick, once it is read; none when it cannot be. */
  const load = useCallback(async () => {
    loading.current ??= readAccessModePreference().then(
      (stored) => {
        // A pick made before this read ended is newer than what it read.
        if (!latest.current.last) update(stored)
      },
      (error) => logError(error, { operation: 'read-access-mode' }),
    )
    await loading.current
    return latest.current
  }, [update])

  useEffect(() => {
    void load()
    return watchAccessModePreference((stored) => {
      if (stored.at === latest.current.at) return
      update(stored)
      onPickedElsewhere?.()
    })
  }, [load, onPickedElsewhere, update])

  const pick = useCallback(
    async (mode: ChatAccessMode) => {
      await load()
      update(withPick(latest.current, mode))
      // Incognito leaves nothing on disk.
      if (await isIncognitoWindow()) return
      await saveAccessModePreference(latest.current)
    },
    [load, update],
  )

  return { preference, load, pick }
}

/** A chat's own mode, as opposed to one assumed while it has none. */
interface OwnMode {
  mode: ChatAccessMode
  /** Picked in this view, also once the server has confirmed it. */
  picked?: boolean
  /** Picked here, and the server has not confirmed it yet. */
  unconfirmed?: boolean
  /** The modes this view gave the chat before, which the server may still have. */
  replaces?: ReadonlySet<ChatAccessMode>
}

/** A question to the server for the mode of one chat, asked before a send. */
export interface AccessModeQuestion {
  id: string
  answer: Promise<{
    /** The chat's mode in this view when it was asked. */
    own?: OwnMode
    /** Undefined when the server did not say. */
    saved?: ChatAccessMode | null
  }>
  /** Ends the wait for the server, when it is shared with other questions. */
  limit?: AbortSignal
}

/** Whether a pick made the chat stricter than all it replaces. */
function isStricterPick({ mode, replaces }: OwnMode): boolean {
  const before = [...(replaces ?? [])].filter((each) => each !== mode)
  return (
    before.length > 0 &&
    before.every((each) => stricterMode(mode, each) === mode)
  )
}

/** Waits for `work`, but no longer than until `limit`. */
function withinLimit(work: Promise<void>, limit?: AbortSignal): Promise<void> {
  if (!limit) return work
  const over = new Promise<void>((resolve) => {
    if (limit.aborted) resolve()
    limit.addEventListener('abort', () => resolve(), { once: true })
  })
  return Promise.race([work, over])
}

/**
 * The access mode of the chat a view shows.
 *
 * The server keeps every chat's mode and uses it for each step. The view asks
 * it again whenever it may have changed and hands it every pick, so what is
 * shown is what the agent works in.
 */
export function useChatAccessMode({
  conversationId,
  conversationIdRef,
  startedHereRef,
  initialAccessMode,
}: {
  conversationId: string
  conversationIdRef: RefObject<string>
  /** The chats this view started, as opposed to opened. */
  startedHereRef: RefObject<ReadonlySet<string>>
  /** Picked on the home page for the chat this view starts with. */
  initialAccessMode?: ChatAccessMode
}) {
  // By conversation, so a pick the server missed survives a look at another.
  const [ownModes, setOwnModes] = useState<ReadonlyMap<string, OwnMode>>(
    () =>
      new Map(
        initialAccessMode && [
          [
            conversationId,
            { mode: initialAccessMode, picked: true, unconfirmed: true },
          ],
        ],
      ),
  )
  const ownModesRef = useRef(ownModes)
  const ownOf = (id: string) => ownModesRef.current.get(id)
  const setOwn = (id: string, own: OwnMode) => {
    ownModesRef.current = new Map(ownModesRef.current).set(id, own)
    setOwnModes(ownModesRef.current)
  }
  /** Counts what changes the mode, so an older answer cannot undo it. */
  const changes = useRef(0)
  /** The message that is on its way, and the mode it was sent with. */
  const sending = useRef<{ id: string; mode: ChatAccessMode } | undefined>(
    undefined,
  )
  /** Picks that were handed to the server, with the save while it runs. */
  const saves = useRef(
    new WeakMap<OwnMode, { running?: Promise<void>; askedAgain?: boolean }>(),
  )

  const refreshRef = useRef(async () => {})
  const refresh = useCallback(() => refreshRef.current(), [])
  const { preference, load, pick } = useAccessModePreference(refresh)

  /** The mode of a chat that has none of its own. */
  const assumed = (id: string, known: AccessModePreference) =>
    startedHereRef.current.has(id) ? newChatMode(known) : unknownChatMode(known)

  /**
   * Hands a pick to the server. That settles it, whichever chat is shown by
   * then: a mode set elsewhere later must not be overwritten with it again.
   */
  const sendPick = async (id: string, picked: OwnMode, isRepeated: boolean) => {
    const serverUrl = await resolveAgentServerUrl()
    if (isRepeated) {
      // The first try may have arrived, and the mode may be a newer one now.
      const saved = await fetchAccessMode(serverUrl, id)
      if (ownOf(id) !== picked) return
      if (
        saved &&
        saved !== picked.mode &&
        !picked.replaces?.has(saved) &&
        stricterMode(saved, picked.mode) === saved
      ) {
        setOwn(id, { mode: saved })
        return
      }
    }
    const known = await putAccessMode(serverUrl, id, picked.mode)
    // A message sent before the pick may still reach the server after it, and
    // takes the chat back to its own mode when that is stricter.
    const sent = sending.current?.id === id ? sending.current.mode : picked.mode
    if (
      known &&
      ownOf(id) === picked &&
      stricterMode(picked.mode, sent) === picked.mode
    ) {
      setOwn(id, { mode: picked.mode, picked: true })
    }
  }

  /**
   * The same without failing. While a save runs, a looser pick is not sent
   * again: it could undo a stricter mode set since. A stricter pick is, because
   * the agent must not go on in the looser mode when the first save hangs.
   */
  const savePick = (id: string, picked: OwnMode): Promise<void> => {
    const earlier = saves.current.get(picked)
    if (earlier?.running && !isStricterPick(picked)) {
      earlier.askedAgain = true
      return earlier.running
    }
    const save: { running?: Promise<void>; askedAgain?: boolean } = {}
    save.running = sendPick(id, picked, earlier !== undefined)
      .catch((error) => {
        logError(error, { operation: 'sync-access-mode' })
        return true
      })
      .then((hasFailed) => {
        save.running = undefined
        if (hasFailed && save.askedAgain && ownOf(id) === picked) {
          void savePick(id, picked)
        }
      })
    saves.current.set(picked, save)
    return save.running
  }

  /** Reads the chat's mode from the server, or hands it a pick made here. */
  refreshRef.current = async () => {
    const id = conversationIdRef.current
    changes.current += 1
    const change = changes.current
    const isCurrent = () =>
      changes.current === change && conversationIdRef.current === id
    const picked = ownOf(id)
    if (picked?.unconfirmed) return savePick(id, picked)
    try {
      const serverUrl = await resolveAgentServerUrl()
      const saved = await fetchAccessMode(serverUrl, id)
      const known = await load()
      if (!isCurrent()) return
      if (saved) {
        // The same mode says nothing new: it stays the pick it was.
        if (ownOf(id)?.mode !== saved) setOwn(id, { mode: saved })
      }
      // Settled now, so a pick in another chat cannot widen this one.
      else if (
        !ownOf(id) &&
        (saved === null || !startedHereRef.current.has(id))
      )
        setOwn(id, { mode: unknownChatMode(known) })
    } catch (error) {
      logError(error, { operation: 'sync-access-mode' })
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: another chat is shown
  useEffect(() => {
    void refresh()
  }, [conversationId, refresh])

  // Picked meanwhile on the phone, or in a window that cannot announce it.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'hidden') void refresh()
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const setAccessMode = async (mode: ChatAccessMode) => {
    const id = conversationIdRef.current
    changes.current += 1
    const before = ownOf(id)
    const replaces = new Set(before?.unconfirmed ? before.replaces : [])
    if (before) replaces.add(before.mode)
    if (sending.current?.id === id) replaces.add(sending.current.mode)
    setOwn(id, { mode, picked: true, unconfirmed: true, replaces })
    try {
      await pick(mode)
      await refresh()
      // Other windows ask the server when a pick is saved, and it has this
      // one only now.
      if (ownOf(id)?.mode === mode) await pick(mode)
    } catch (error) {
      logError(error, { operation: 'save-access-mode' })
    }
  }

  /** Asks the server for a chat's mode, or hands it a pick made here. */
  const askAccessMode = (
    id: string,
    limit?: AbortSignal,
  ): AccessModeQuestion => {
    const ask = async () => {
      await load()
      let own = ownOf(id)
      try {
        const serverUrl = await resolveAgentServerUrl()
        own = ownOf(id)
        // A message never widens a chat's mode on the server; only a pick does.
        if (own?.unconfirmed) {
          await withinLimit(savePick(id, own), limit)
          return { own: ownOf(id) }
        }
        return { own, saved: await fetchAccessMode(serverUrl, id, limit) }
      } catch (error) {
        logError(error, { operation: 'sync-access-mode' })
        return { own }
      }
    }
    return { id, answer: ask(), limit }
  }

  /**
   * The mode to send the chat's next message with; the view shows it too.
   * Try again asks for it early and passes the question on.
   */
  const accessModeForSend = async (
    id: string,
    asked?: AccessModeQuestion,
  ): Promise<ChatAccessMode> => {
    const mode = await modeForSend(id, asked)
    sending.current = { id, mode }
    return mode
  }

  const modeForSend = async (
    id: string,
    asked?: AccessModeQuestion,
  ): Promise<ChatAccessMode> => {
    const known = await load()
    const question = asked?.id === id ? asked : askAccessMode(id)
    let { own, saved } = await question.answer
    // Picked while Try again was still looking for the message. Once the time
    // is up it only travels with the message; the pick is saved on its own.
    if (question === asked && !question.limit?.aborted && ownOf(id) !== own) {
      const again = await askAccessMode(id, question.limit).answer
      // The first answer is from before the pick.
      if (again.saved !== undefined) ({ own, saved } = again)
    }
    // Read after the wait: a pick made here meanwhile is newer than the answer.
    const current = ownOf(id)
    if (current?.unconfirmed || (current?.picked && current !== own)) {
      return current.mode
    }
    let mode =
      saved ??
      current?.mode ??
      (saved === null ? unknownChatMode(known) : assumed(id, known))
    // Changed since it was asked: which is newer is not known.
    if (current && current !== own) {
      mode = stricterMode(mode, current.mode)
    }
    if (conversationIdRef.current === id) {
      changes.current += 1
      setOwn(id, { mode })
    }
    return mode
  }

  /** The sent message was answered or refused: agree on the mode again. */
  const onSendSettled = useCallback(() => {
    sending.current = undefined
    void refresh()
  }, [refresh])

  /**
   * The mode saved with a restored conversation, known before the separate
   * mode read answers. It never widens a mode already held for that chat.
   */
  const rememberServerMode = useCallback((id: string, mode: ChatAccessMode) => {
    const existing = ownModesRef.current.get(id)
    // A pick made here, or still on its way to the server, stays the mode.
    if (
      existing?.picked ||
      existing?.unconfirmed ||
      existing?.replaces !== undefined
    ) {
      return
    }
    if (existing && stricterMode(existing.mode, mode) !== mode) return
    if (existing?.mode === mode) return
    ownModesRef.current = new Map(ownModesRef.current).set(id, { mode })
    setOwnModes(ownModesRef.current)
  }, [])

  return {
    accessMode:
      ownModes.get(conversationId)?.mode ?? assumed(conversationId, preference),
    setAccessMode,
    askAccessMode,
    accessModeForSend,
    rememberServerMode,
    onSendSettled,
  }
}
