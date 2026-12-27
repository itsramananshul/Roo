const APPROX_CHARS_PER_TOKEN = 3

/**
 * Largest index at or below `end` that does not split a UTF-16 surrogate pair,
 * so a cut never leaves half an emoji or other non-BMP character.
 */
export function safeSliceEnd(text: string, end: number): number {
  const at = Math.max(0, Math.min(end, text.length))
  if (at === 0 || at === text.length) return at
  const before = text.charCodeAt(at - 1)
  const after = text.charCodeAt(at)
  const splitsPair =
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  return splitsPair ? at - 1 : at
}

/** Estimates plain text tokens with the same chars/3 heuristic used by compaction. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / APPROX_CHARS_PER_TOKEN)
}

/** Returns the longest prefix that stays within the estimated token limit. */
export function sliceTextByEstimatedTokens(
  text: string,
  maxTokens: number,
): string {
  if (estimateTextTokens(text) <= maxTokens) return text

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2)
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  return text.slice(0, safeSliceEnd(text, low))
}
