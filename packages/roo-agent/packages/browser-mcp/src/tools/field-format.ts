/**
 * Whether a field only put its own formatting on a value: "(555) 123-4567" for
 * 5551234567, "1,250" for 1250. Such a field never equals what was typed, and
 * filling it again changes nothing.
 *
 * Letters and digits alone do not decide it: 12.50 and 1250 have the same ones,
 * and so do -5 and 5. So whatever stands between them is looked at too, and
 * anything that could change the meaning (a decimal mark, a minus sign, a date
 * or range that lost its separator) is not formatting.
 */
export function onlyFormatted(held: string, value: string): boolean {
  const a = split(value)
  const b = split(held)
  if (a.chars.length === 0 || a.chars.join('') !== b.chars.join('')) {
    return false
  }
  const last = a.chars.length
  // "(5)" is minus five in bookkeeping; "(555) 123" closes before the end.
  const wrapped = b.gaps[0]?.includes('(') && b.gaps[last]?.includes(')')
  if (wrapped && !a.gaps[0]?.includes('(')) return false
  return a.gaps.every((gap, i) => {
    const now = b.gaps[i] as string
    if (i === 0 || i === last) return bare(gap) === bare(now)
    return sameGap(gap, now, b, i)
  })
}

interface Pieces {
  /** Letters and digits, lower case, each with its accents. */
  chars: string[]
  /** What stands before, between and after them: one more than `chars`. */
  gaps: string[]
}

function split(text: string): Pieces {
  const chars: string[] = []
  const gaps: string[] = []
  let end = 0
  for (const match of text.matchAll(/[\p{L}\p{N}]\p{M}*/gu)) {
    gaps.push(text.slice(end, match.index))
    chars.push(match[0].toLowerCase())
    end = match.index + match[0].length
  }
  gaps.push(text.slice(end))
  return { chars, gaps }
}

/** The start or end of a value without what a mask puts there. */
function bare(gap: string): string {
  return gap.replace(/[\s\p{Sc}+()]/gu, '')
}

/** Whether the gap between two characters still says the same. */
function sameGap(was: string, now: string, held: Pieces, i: number): boolean {
  if (was.trim() === now.trim() && (was === '') === (now === '')) return true
  if (/[.,]/.test(was)) return false
  // A minus sign after a space: "10 -5".
  if (/\s[-\u2212]/.test(was) && !/[-\u2212]/.test(now)) return false
  if (now === ',') return was === '' && groupsThousands(held, i)
  if (now === '.') {
    // One dot may be a decimal mark; 123.456.7890 has none.
    return was === '' && held.gaps.filter((gap) => gap === '.').length > 1
  }
  if (/[.,]/.test(now)) return false
  if (was === '') return /^[\s()/:-]*$/.test(now)
  return was.trim() === '' ? now !== '' : now.trim() !== ''
}

/** Whether the comma at `i` starts a group of thousands (or lakhs: 1,00,000). */
function groupsThousands(held: Pieces, i: number): boolean {
  let digits = 0
  let at = i
  do {
    if (!/\d/.test(held.chars[at] as string)) return false
    digits++
    at++
  } while (held.gaps[at] === '' && at < held.chars.length)
  return digits === 3 || (digits === 2 && held.gaps[at] === ',')
}
