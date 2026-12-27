/** How a tag that means something in our prompts begins. */
const TAG_START =
  /<\/?(?:selected_text|USER_QUERY|page_context|memory|site_knowledge|AGENT_PROMPT|soul|security|workspace)/i
const LONGEST_START = '</site_knowledge'.length

/**
 * Strips XML-like tags that match our prompt delimiters, to prevent injection.
 *
 * Removing one tag can join the text around it into another, so this goes on
 * until none is left. Text can be written to need as many rounds as it has
 * tags. To stay linear, a round looks only at the places where the round
 * before it removed something: the characters are a linked list, and a tag is
 * cut out by linking its neighbours.
 */
export function sanitizeForPrompt(text: string): string {
  let starts = Array.from(
    text.matchAll(new RegExp(TAG_START, 'gi')),
    (match) => match.index + 1,
  )
  if (starts.length === 0) return text

  // Characters count from 1; 0 and `end` are the edges.
  const end = text.length + 1
  const next = Int32Array.from({ length: end + 1 }, (_, i) => i + 1)
  const previous = Int32Array.from({ length: end + 1 }, (_, i) => i - 1)
  /** The first `>` from a place on; shortened on the way, as some go. */
  const close = new Int32Array(end + 1).fill(end)
  for (let i = end - 1; i > 0; i--) {
    close[i] = text[i - 1] === '>' ? i : close[i + 1]
  }
  const closeFrom = (place: number): number => {
    let i = place
    while (close[i] !== i) {
      close[i] = close[close[i]]
      i = close[i]
    }
    return i
  }

  while (starts.length > 0) {
    const joints: number[] = []
    let done = 0
    for (const start of starts) {
      if (start <= done) continue
      const last = closeFrom(start)
      if (last === end) break
      close[last] = close[last + 1]
      const before = previous[start]
      const after = next[last]
      next[before] = after
      previous[after] = before
      joints.push(before)
      done = last
    }
    starts = joints.flatMap((joint) => {
      let start = joint
      for (let i = 1; i < LONGEST_START && start > 0; i++) {
        if (text[start - 1] === '<') break
        start = previous[start]
      }
      let joined = ''
      for (let i = start; i > 0 && i < end; i = next[i]) {
        if (joined.length === LONGEST_START) break
        joined += text[i - 1]
      }
      return joined.search(TAG_START) === 0 ? [start] : []
    })
  }

  const kept: string[] = []
  for (let from = next[0]; from < end; ) {
    let to = from
    while (next[to] === to + 1 && to + 1 < end) to++
    kept.push(text.slice(from - 1, to))
    from = next[to]
  }
  return kept.join('')
}
