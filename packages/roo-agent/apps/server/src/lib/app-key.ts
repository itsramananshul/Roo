/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * How Roo's own pages prove who they are on a GET.
 *
 * Chrome sends no Origin on an extension page's GET, so Roo's GETs and
 * another extension's look the same. A POST always names its origin: Roo's
 * pages fetch this key with one (routes/app-key.ts) and send it back on their
 * GETs. It lives as long as the process and is never stored or logged.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

const APP_KEY = randomBytes(32).toString('hex')

export function getAppKey(): string {
  return APP_KEY
}

export function isAppKey(value: string | undefined): boolean {
  if (value?.length !== APP_KEY.length) return false
  return timingSafeEqual(Buffer.from(value), Buffer.from(APP_KEY))
}
