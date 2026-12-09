import { describe, expect, it } from 'bun:test'
import {
  computerInput,
  SCREENSHOT_LIMITS,
  screenshotScale,
  toKeyCombo,
  toViewport,
} from './computer'

describe('computer coordinates', () => {
  it('scales screenshots to the long-edge and area limits', () => {
    expect(screenshotScale({ width: 800, height: 600 })).toBe(1)
    const wide = screenshotScale({ width: 2560, height: 1440 })
    expect(Math.round(2560 * wide)).toBeLessThanOrEqual(
      SCREENSHOT_LIMITS.MAX_EDGE,
    )
    expect(2560 * wide * 1440 * wide).toBeLessThanOrEqual(
      SCREENSHOT_LIMITS.MAX_PIXELS + 1,
    )
    expect(screenshotScale({ width: 0, height: 0 })).toBe(1)
  })

  it('maps screenshot pixels back to CSS pixels', () => {
    expect(toViewport([640, 360], 0.5)).toEqual({ x: 1280, y: 720 })
  })
})

describe('toKeyCombo', () => {
  it('accepts xdotool and OpenAI key names', () => {
    expect(toKeyCombo('ctrl+shift+t')).toBe('Control+Shift+t')
    expect(toKeyCombo('Return')).toBe('Enter')
    expect(toKeyCombo('Page_Down')).toBe('PageDown')
    expect(toKeyCombo(['CTRL', 'A'])).toBe('Control+a')
    expect(toKeyCombo(['ENTER'])).toBe('Enter')
    expect(toKeyCombo('super+Left')).toBe('Meta+ArrowLeft')
    expect(toKeyCombo('f5')).toBe('F5')
  })
})

describe('computer input', () => {
  it('validates actions and bounds', () => {
    expect(
      computerInput.safeParse({
        page: 1,
        action: 'click',
        coordinate: [10, 20],
      }).success,
    ).toBe(true)
    expect(
      computerInput.safeParse({ page: 1, action: 'teleport' }).success,
    ).toBe(false)
    expect(
      computerInput.safeParse({ page: 1, action: 'wait', duration: 999 })
        .success,
    ).toBe(false)
  })
})
