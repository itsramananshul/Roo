/**
 * One act at a time per page. Text goes to the page key by key, so two fills
 * sent together (models send calls in parallel) mixed their letters, and one
 * moved the keyboard away while the other was still typing. Different pages
 * do not wait for each other.
 */

const turns = new Map<string, Promise<void>>()

/**
 * Runs `task` once every earlier one for `page` is done. A stopped call gives
 * up its turn at once: its last request may hang on a page that a dialog
 * holds, and the acts after it must not wait for that.
 */
export async function takeActTurn<T>(
  page: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const previous = turns.get(page) ?? Promise.resolve()
  let release = () => {}
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  const turn = previous.then(() => done)
  turns.set(page, turn)
  turn.then(() => {
    if (turns.get(page) === turn) turns.delete(page)
  })
  signal?.addEventListener('abort', release, { once: true })
  try {
    await previous
    signal?.throwIfAborted()
    return await task()
  } finally {
    signal?.removeEventListener('abort', release)
    release()
  }
}
