/** Asks Roo's server whether a custom MCP app answers at this URL. */
export async function probeCustomMcpServer(
  baseUrl: string,
  url: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/mcp-manager/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    })
    if (!response.ok) return false
    const body = (await response.json()) as { ok?: unknown }
    return body.ok === true
  } catch {
    return false
  }
}
