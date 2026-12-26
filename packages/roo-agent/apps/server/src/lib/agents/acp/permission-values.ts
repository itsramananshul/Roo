/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Small helpers for reading a permission request and showing parts of it.
 */

/** Format signs, line separators, and letters that are drawn as nothing. */
const HIDDEN_SIGNS =
  /[^\n\t\P{Cc}]|\p{Cf}|\p{Zl}|\p{Zp}|\u034F|[\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu

/** Shows signs that hide or turn round parts of a text. */
export function readable(value: string): string {
  return value.replaceAll('\r\n', '\n').replace(HIDDEN_SIGNS, '\uFFFD')
}

export function oneLine(value: string): string {
  return readable(value).replace(/[\n\t]/g, '\uFFFD')
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

export function texts(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => text(item) !== undefined)
    : []
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One thing an answer holds for; see PermissionQuestion.covers. */
export function key(kind: string, value: unknown): string {
  return JSON.stringify([kind, value])
}
