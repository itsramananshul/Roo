import { describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {} },
}))
mock.module('./server-health', () => ({
  waitForServerHealth: async () => true,
}))

const { MCPServerHeader } = await import('./MCPServerHeader')

const SERVER_URL = 'http://127.0.0.1:9200/mcp'

function render() {
  const html = renderToStaticMarkup(
    createElement(MCPServerHeader, {
      serverUrl: SERVER_URL,
      isLoading: false,
      error: null,
    }),
  )
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document
}

describe('MCPServerHeader', () => {
  // A narrow window must let the URL and its card give way instead of pushing
  // the copy, restart and Docs controls past the edge of the page.
  it('lets the URL, its column and its row shrink and wrap', () => {
    const document = render()
    const url = [...document.querySelectorAll('div')]
      .filter((node) => node.textContent === SERVER_URL)
      .at(-1)
    expect(url).toBeDefined()
    expect(url?.classList.contains('min-w-0')).toBe(true)
    expect(url?.classList.contains('flex-1')).toBe(true)
    expect(url?.classList.contains('wrap-anywhere')).toBe(true)
    // The line may end before the port or after it, never inside it.
    const port = url?.querySelector('.whitespace-nowrap')
    expect(port?.textContent).toBe(':9200')
    expect(port?.previousElementSibling?.tagName).toBe('WBR')
    expect(port?.nextElementSibling?.tagName).toBe('WBR')

    const row = url?.parentElement
    expect(row?.classList.contains('min-w-0')).toBe(true)
    expect(row?.classList.contains('flex-1')).toBe(true)
    expect(row?.classList.contains('flex-wrap')).toBe(true)
    expect(row?.querySelector('[title="Copy URL"]')).not.toBeNull()
    expect(row?.querySelector('[title="Restart server"]')).not.toBeNull()

    const heading = document.querySelector('h2')
    const titleRow = heading?.parentElement
    expect(titleRow?.classList.contains('flex-wrap')).toBe(true)
    const column = titleRow?.parentElement
    expect(column?.classList.contains('min-w-0')).toBe(true)
    expect(column?.classList.contains('flex-1')).toBe(true)
  })
})
