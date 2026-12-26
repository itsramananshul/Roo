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
