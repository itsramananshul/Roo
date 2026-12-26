const FALLBACK_ERROR_TEXT = 'The step failed'

function textOfBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => (block as { text?: unknown } | null)?.text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n')
    .trim()
}

/**
 * The error text of a finished call whose tool reported a failure, or
 * undefined when it did not. An MCP tool reports one as an ordinary result
 * with `isError: true`, so its part still ends as `output-available`; Roo's
 * file tools do the same with `{ text, isError }`.
 */
export function failedOutputText(
  state: string,
  output: unknown,
): string | undefined {
  if (state !== 'output-available' || !output || typeof output !== 'object') {
    return undefined
  }
  const result = output as {
    isError?: unknown
    content?: unknown
    text?: unknown
  }
  if (result.isError !== true) return undefined
  const text =
    typeof result.text === 'string'
      ? result.text.trim()
      : textOfBlocks(result.content)
  return text || FALLBACK_ERROR_TEXT
}
