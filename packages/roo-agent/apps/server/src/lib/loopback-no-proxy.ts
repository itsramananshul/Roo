/**
 * @license
 * Copyright 2025 BrowserOS
 */

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1']

/**
 * Keeps requests to this computer away from a proxy set in the environment.
 * Bun sends loopback requests through HTTP_PROXY too, so the server would ask
 * the proxy for its own browser and never start. Agents inherit the result.
 */
export function addLoopbackToNoProxy(
  env: Record<string, string | undefined> = process.env,
): void {
  const upper = env.NO_PROXY
  const lower = env.no_proxy
  // Programs differ in which spelling they read, so both get the user's list.
  const nextUpper = withLoopback(upper || lower)
  const nextLower = withLoopback(lower || upper)
  env.NO_PROXY = nextUpper
  env.no_proxy = nextLower
}

function withLoopback(value = ''): string {
  const hosts = value
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)
  if (hosts.includes('*')) return value
  const missing = LOOPBACK_HOSTS.filter((host) => !hosts.includes(host))
  return [...hosts, ...missing].join(',')
}
