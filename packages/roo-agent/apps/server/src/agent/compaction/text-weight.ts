/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * How many Latin characters one UTF-16 unit counts for in a token estimate.
 * Tokenizers were made for Latin text: a Chinese, Japanese, Korean, Hindi or
 * Thai character takes up to a whole token, a Cyrillic, Greek, Hebrew or
 * Arabic one up to half. Erring high only compacts a little early; erring low
 * sends a prompt the provider refuses.
 */
export function charWeight(code: number): number {
  if (code < 0x370) return 1
  return code < 0x900 ? 1.5 : 3
}

/** The length of a text in Latin characters that take as many tokens. */
export function textWeight(text: string): number {
  let weight = 0
  for (let i = 0; i < text.length; i++) weight += charWeight(text.charCodeAt(i))
  return weight
}

/** How much to cut off the end of a text to take `weight` off, at most `max`. */
export function cutForWeight(
  text: string,
  weight: number,
  max: number,
): { cut: number; freed: number } {
  let cut = 0
  let freed = 0
  while (freed < weight && cut < max) {
    cut += 1
    freed += charWeight(text.charCodeAt(text.length - cut))
  }
  return { cut, freed }
}
