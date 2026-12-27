import { expect, it } from 'bun:test'
import { ACCESS_MODES } from './ChatAccessModeToggle'

it('describes Auto in two short lines without cutting off its text', () => {
  const auto = ACCESS_MODES.find((mode) => mode.value === 'auto')
  expect(auto?.description).toBe(
    'Asks before it sends, buys or deletes; read-only, no shell',
  )
  expect(auto?.description.length).toBeLessThanOrEqual(60)
})
