/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Opening a file whose path was checked before, without following a link that
 * was put under that name since. The path must hold no links of its own, so
 * resolve it with realpath first.
 */

import { constants } from 'node:fs'

/**
 * O_NOFOLLOW_ANY from macOS's sys/fcntl.h, which Node does not name: refuses a
 * link anywhere in the path. Elsewhere O_NOFOLLOW covers the last part only;
 * code is not confined to the workspace there, so it gains nothing by a link.
 */
export const NO_LINKS =
  process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)

const OPEN_FLAGS = {
  r: constants.O_RDONLY,
  w: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
  a: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
}

/** The open mode `mode`, failing with ELOOP on a link where the system can. */
export function withoutLinks(mode: keyof typeof OPEN_FLAGS): string | number {
  return NO_LINKS ? OPEN_FLAGS[mode] | NO_LINKS : mode
}
