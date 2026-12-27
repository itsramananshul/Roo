import { expect, it } from 'bun:test'
import { features } from './Features'

it('says Auto and Manual both ask before risky steps, and only Full access does not', () => {
  const handoff = features.find((feature) => feature.id === 'handoff')
  expect(handoff).toBeDefined()
  const text = handoff?.detailedDescription ?? ''
  expect(text).toContain('Manual and Auto')
  expect(text).toContain('sends, buys or deletes')
  expect(text).toContain('uploads a file')
  expect(text).toContain('download')
  expect(text).toContain('Full access acts without asking.')
  expect(text).not.toContain('Auto works on its own')
  expect(text).not.toContain('Manual asks first')
  expect(handoff?.highlights.join(' ')).not.toContain('Manual approval')
})

it('says voice transcription runs on this computer by default', () => {
  const voice = features.find((feature) => feature.id === 'voice')
  expect(voice?.detailedDescription).toContain('on your computer by default')
})
