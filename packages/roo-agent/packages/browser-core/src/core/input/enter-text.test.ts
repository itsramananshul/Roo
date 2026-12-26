import { describe, expect, it } from 'bun:test'
import { pageWithFrame } from './focus-fight.test-support'

const values = (fields: { value: string }[]) => fields.map((f) => f.value)

describe('filling a code', () => {
  const anySite = () => {}

  it('goes from box to box, whether or not the page moves the focus', async () => {
    for (const moves of [true, false]) {
      const { frame, fields, input } = pageWithFrame({ boxes: 6, steals: true })
      if (moves) {
        for (const [i, box] of fields.entries())
          box.onInput = () => fields[i + 1]?.focus()
      }
      expect(await input.fillCode('e1', '481516', anySite)).toBe('filled')
      expect(values(fields)).toEqual([...'481516'])
      expect(frame.got).toBe('')
    }
  })

  it('enters nothing when the site of the field is refused', async () => {
    const { fields, input } = pageWithFrame({ origin: 'https://evil.test' })
    const filling = input.fillCode('e1', '481516', (origin) => {
      throw new Error(`refused ${origin}`)
    })
    await expect(filling).rejects.toThrow('refused https://evil.test')
    expect(values(fields)).toEqual([''])
  })

  it('tells a page that does not take the code from one that went on with it', async () => {
    const emptied = pageWithFrame()
    const [field] = emptied.fields
    if (field) field.onInput = () => (field.value = '')
    expect(await emptied.input.fillCode('e1', '481516', anySite)).toBe(
      'changed',
    )

    const sent = pageWithFrame()
    const [last] = sent.fields
    if (last) last.onInput = () => (last.isConnected = last.value.length < 6)
    expect(await sent.input.fillCode('e1', '481516', anySite)).toBe('went on')
  })
})
