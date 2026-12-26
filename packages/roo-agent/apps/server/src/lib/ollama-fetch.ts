/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const NO_THINKING = 'does not support thinking'

/** The JSON request body without `reasoning_effort`; undefined if it has none. */
function withoutReasoningEffort(body: RequestInit['body']): string | undefined {
  if (typeof body !== 'string') return undefined
  const { reasoning_effort, ...rest } = JSON.parse(body)
  return reasoning_effort === undefined ? undefined : JSON.stringify(rest)
}

/**
 * Ollama refuses a request that sets a reasoning effort for a model that cannot
 * think (llama3.2, for one). Roo has no list of what a local model can do, so
 * it sends the saved effort, and when Ollama refuses it, sends the request
 * again without one. Later requests for the same model leave it out at once.
 */
export function createOllamaFetch(): typeof fetch {
  let cannotThink = false
  return (async (url: RequestInfo | URL, options?: RequestInit) => {
    const plainBody = withoutReasoningEffort(options?.body)
    if (plainBody === undefined) return globalThis.fetch(url, options)
    const plain = () => globalThis.fetch(url, { ...options, body: plainBody })
    if (cannotThink) return plain()

    const response = await globalThis.fetch(url, options)
    if (response.status !== 400) return response
    if (!(await response.clone().text()).includes(NO_THINKING)) return response
    cannotThink = true
    return plain()
  }) as typeof fetch
}
