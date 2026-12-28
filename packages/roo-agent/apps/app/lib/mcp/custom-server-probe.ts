/**
 * Asks Roo's server whether a custom MCP app answers at this URL. Undefined
 * when the server could not check, which says nothing about the app.
 */
export async function probeCustomMcpServer(
  baseUrl: string,
  url: string,
  signal?: AbortSignal,
): Promise<boolean | undefined> {
  try {
    const response = await fetch(`${baseUrl}/mcp-manager/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    })
    if (!response.ok) return undefined
    const body = (await response.json()) as { ok?: unknown }
    return body.ok === true
  } catch {
    return undefined
  }
}
