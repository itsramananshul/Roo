/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { readEnv } from '@roo/shared/env/roo-env'
import type { cors } from 'hono/cors'
import { logger } from '../../lib/logger'

export type CorsOptions = Parameters<typeof cors>[0]

/**
 * The native extension's pinned origin. The remote gateway forwards phone
 * requests under this origin so the existing app-origin checks keep applying
 * unchanged; it is the same id `wxt.config.ts` pins in the extension.
 */
export const NATIVE_EXTENSION_ORIGIN =
  'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl'

/**
 * The macOS app loads the extension unpacked with a different manifest key
 * (packaging/macos/build-macos.sh, ROO_EXTENSION_KEY), so it runs under this id.
 */
export const MAC_EXTENSION_ORIGIN =
  'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica'

const STATIC_ALLOWED_ORIGINS = new Set<string>([
  NATIVE_EXTENSION_ORIGIN,
  MAC_EXTENSION_ORIGIN,
])
const EXTENSION_PROTOCOLS = new Set(['chrome-extension:', 'moz-extension:'])

let cachedAllowedOrigins: Set<string> | null = null

/**
 * Converts configured URLs into the exact origin strings browsers send.
 * Extension origins need special handling because URL.origin is "null" for them.
 */
function normalizeTrustedOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    const isExtensionOrigin = EXTENSION_PROTOCOLS.has(url.protocol)
    const normalized = isExtensionOrigin
      ? `${url.protocol}//${url.host}`
      : url.origin

    if (normalized === 'null' || url.host.length === 0) {
      logger.warn('Ignoring invalid ROO_TRUSTED_ORIGINS entry', {
        value,
      })
      return null
    }

    if (normalized !== value) {
      logger.warn('Normalized ROO_TRUSTED_ORIGINS entry to origin', {
        value,
        normalized,
      })
    }

    return normalized
  } catch {
    logger.warn('Ignoring invalid ROO_TRUSTED_ORIGINS entry', { value })
    return null
  }
}

function buildAllowedOrigins(): Set<string> {
  const fromEnv = (readEnv('ROO_TRUSTED_ORIGINS') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(normalizeTrustedOrigin)
    .filter((value): value is string => value !== null)
  return new Set([...STATIC_ALLOWED_ORIGINS, ...fromEnv])
}

function getAllowedOrigins(): Set<string> {
  if (!cachedAllowedOrigins) {
    cachedAllowedOrigins = buildAllowedOrigins()
  }
  return cachedAllowedOrigins
}

export function resetAllowedOriginsForTesting(): void {
  cachedAllowedOrigins = null
}

export function isAllowedOrigin(origin: string): boolean {
  return getAllowedOrigins().has(origin)
}

/**
 * True only for Roo's own extension: an exact allowed origin (built in or
 * from ROO_TRUSTED_ORIGINS) that is an extension origin. Other extensions
 * and loopback web pages are refused.
 */
export function isRooExtensionOrigin(origin: string | undefined): boolean {
  if (!origin || !isAllowedOrigin(origin)) return false
  try {
    return EXTENSION_PROTOCOLS.has(new URL(origin).protocol)
  } catch {
    return false
  }
}

export const defaultCorsConfig: CorsOptions = {
  origin: (origin: string | undefined) => {
    if (origin && isAllowedOrigin(origin)) return origin
    return null
  },
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Accept'],
  credentials: true,
}
