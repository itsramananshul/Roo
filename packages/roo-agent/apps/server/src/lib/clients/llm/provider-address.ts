/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

interface ProviderAddress {
  baseUrl?: string | null
  resourceName?: string | null
  region?: string | null
}

/**
 * Cleans the address fields of a provider as a user may have pasted them. The
 * SDKs put them into request URLs as they are, apart from one trailing slash.
 * Applied when a client is built, so already saved providers work too.
 */
export function normalizeProviderAddress<T extends ProviderAddress>(
  config: T,
): T {
  return {
    ...config,
    baseUrl: config.baseUrl?.trim().replace(/\/+$/, ''),
    resourceName: config.resourceName?.trim(),
    region: config.region?.trim(),
  }
}

/**
 * The Anthropic SDK appends only '/messages' to a custom address and adds '/v1'
 * itself only for api.anthropic.com. Anthropic-style gateways such as MiniMax
 * and Moonshot serve the API under '/v1' as well, so an address without a
 * version segment gets one.
 */
export function resolveAnthropicBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(trimmed)?.[0]
  if (!origin) return trimmed
  const rest = trimmed.slice(origin.length)
  const queryAt = rest.search(/[?#]/)
  const path = (queryAt === -1 ? rest : rest.slice(0, queryAt)).replace(
    /\/+$/,
    '',
  )
  const suffix = queryAt === -1 ? '' : rest.slice(queryAt)
  if (/\/v\d+$/i.test(path)) return `${origin}${path}${suffix}`
  return `${origin}${path}/v1${suffix}`
}
