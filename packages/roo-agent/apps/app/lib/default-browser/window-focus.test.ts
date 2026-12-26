import { describe, expect, it } from 'bun:test'
import { watchWindowFocus } from './window-focus'

describe('watchWindowFocus', () => {
  it('reports every return to the window until it is stopped', () => {
    const page = new EventTarget()
    let returns = 0
    const stop = watchWindowFocus(page, () => {
      returns += 1
    })
    page.dispatchEvent(new Event('focus'))
    page.dispatchEvent(new Event('focus'))
    expect(returns).toBe(2)
    stop()
    page.dispatchEvent(new Event('focus'))
    expect(returns).toBe(2)
  })
})
