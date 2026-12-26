/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A fetch without Bun's own idle timeout, which drops a silent request after a
 * few minutes. A local model working through a long prompt can need longer, so
 * the model stream watchdog alone decides when a request has stalled. Only for
 * models that run behind that watchdog.
 */
export function createPatientFetch(
  inner: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = (
    input,
    init,
  ) => globalThis.fetch(input, init),
): typeof globalThis.fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    inner(input, {
      ...init,
      timeout: false,
    } as RequestInit)) as typeof globalThis.fetch
}
