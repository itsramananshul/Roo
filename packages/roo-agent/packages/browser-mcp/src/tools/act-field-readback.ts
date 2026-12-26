import type { FieldText } from '@roo/browser-core/core/input/field'
import type { BrowserSession } from '@roo/browser-core/core/session'

/**
 * After act enters text (fill, type, type_at, press), its result quotes what
 * the field now holds. The diff alone does not show it, and a model that never
 * looks at the field cannot see that its text landed in the wrong place, was
 * cut short or went in twice. Best effort: a field that cannot be read within
 * READBACK_TIMEOUT_MS is left out and the act result stands.
 */

type InputApi = ReturnType<BrowserSession['input']>

/** Kinds that enter text, and so get a readback of the field they typed into. */
export const TEXT_ENTRY_KINDS: ReadonlySet<string> = new Set([
  'fill',
  'type',
  'type_at',
  'press',
])

/** Longer field text is quoted as its head and tail with the middle elided. */
export const READBACK_MAX_CHARS = 4_000
const READBACK_EDGE_CHARS = 1_500
const READBACK_TIMEOUT_MS = 2_000

interface ReadbackArgs {
  kind: string
  ref?: string
  value?: string
  clear?: boolean
  fields?: { ref: string; value: string }[]
}

/** The readback lines for an act that entered text; empty when nothing could be read. */
export async function fieldReadback(
  args: ReadbackArgs,
  input: Pick<InputApi, 'readField' | 'readFocusedField'>,
): Promise<string[]> {
  if (!TEXT_ENTRY_KINDS.has(args.kind)) return []
  if (args.kind === 'fill') {
    const fields =
      args.fields ??
      (args.ref && args.value !== undefined
        ? [{ ref: args.ref, value: args.value }]
        : [])
    const lines: string[] = []
    for (const field of fields) {
      const read = await bounded(() => input.readField(field.ref))
      // With clear:false the value joins the old text, so it never equals it.
      const intended = args.clear === false ? undefined : field.value
      if (read) lines.push(formatFieldReadback(field.ref, read, intended))
    }
    return lines
  }
  const read = await bounded(() => input.readFocusedField())
  return read ? [formatFieldReadback(undefined, read)] : []
}

/**
 * One field's readback. With `intended` (a fill), a field whose text differs
 * from the value asked for says so, so the mismatch cannot be missed.
 */
export function formatFieldReadback(
  ref: string | undefined,
  field: FieldText,
  intended?: string,
): string {
  const name = ref ? `Field ${ref}` : 'Focused field'
  if (field.secret) {
    return `${name} (password) now holds ${field.length} characters.`
  }
  const lines = [
    `${name} (${field.kind}) now contains ${field.length} characters:`,
    quote(field.text),
  ]
  if (intended !== undefined && normalize(field.text) !== normalize(intended)) {
    lines.push(
      `It does not match the ${intended.length}-character value you filled. Fill it again (fill replaces the whole content); do not type more into it.`,
    )
  }
  return lines.join('\n')
}

function quote(text: string): string {
  if (text.length <= READBACK_MAX_CHARS) return `"""\n${text}\n"""`
  const omitted = text.length - 2 * READBACK_EDGE_CHARS
  return `"""\n${text.slice(0, READBACK_EDGE_CHARS)}\n[... ${omitted} characters omitted ...]\n${text.slice(-READBACK_EDGE_CHARS)}\n"""`
}

/** Rich-text editors re-render whitespace (nbsp, trailing newline, blank lines); \s covers nbsp. */
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

async function bounded(
  read: () => Promise<FieldText | null>,
): Promise<FieldText | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve()
        .then(read)
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), READBACK_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
