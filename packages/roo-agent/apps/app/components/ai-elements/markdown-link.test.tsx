/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MarkdownLink } = await import('./markdown-link')

let root: ReturnType<typeof createRoot>

beforeEach(() => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('MarkdownLink', () => {
  it('scrolls to a heading in the reply instead of opening a new tab', async () => {
    const heading = document.createElement('h2')
    heading.id = 'my-heading'
    let scrolled = 0
    heading.scrollIntoView = () => {
      scrolled += 1
    }
    document.body.appendChild(heading)
    await act(async () =>
      root.render(createElement(MarkdownLink, { href: '#my-heading' }, 'go')),
    )
    const anchor = document.querySelector('a') as HTMLAnchorElement
    expect(anchor.getAttribute('href')).toBe('#my-heading')
    let prevented = 0
    anchor.dispatchEvent(
      Object.assign(
        new dom.window.Event('click', { bubbles: true, cancelable: true }),
        {
          preventDefault() {
            prevented += 1
          },
        },
      ),
    )
    expect(prevented).toBe(1)
    expect(scrolled).toBe(1)
  })

  it('scrolls to the heading in its own reply, not an earlier one', async () => {
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(
            'div',
            { 'data-message-id': 'm1' },
            createElement(MarkdownLink, { href: '#summary' }, 'first'),
          ),
          createElement(
            'div',
            { 'data-message-id': 'm2' },
            createElement(MarkdownLink, { href: '#summary' }, 'second'),
          ),
        ),
      ),
    )
    const scrolls = [0, 0]
    for (const [index, id] of ['m1', 'm2'].entries()) {
      const message = document.querySelector(
        `[data-message-id="${id}"]`,
      ) as HTMLElement
      const heading = document.createElement('h2')
      heading.id = 'summary'
      heading.scrollIntoView = () => {
        scrolls[index] += 1
      }
      message.prepend(heading)
    }
    const second = [...document.querySelectorAll('a')][1]
    await act(async () => {
      second?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true, cancelable: true }),
      )
    })
    expect(scrolls).toEqual([0, 1])
  })
})
