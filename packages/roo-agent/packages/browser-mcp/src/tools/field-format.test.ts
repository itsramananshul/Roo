import { describe, expect, it } from 'bun:test'
import { onlyFormatted } from './field-format'

describe('onlyFormatted', () => {
  it('accepts what masks add', () => {
    for (const [value, held] of [
      ['5551234567', '(555) 123-4567'],
      ['555-123-4567', '(555) 123-4567'],
      ['5551234567', '555.123.4567'],
      ['+15551234567', '+1 (555) 123-4567'],
      ['4242424242424242', '4242 4242 4242 4242'],
      ['1226', '12 / 26'],
      ['03042026', '03/04/2026'],
      ['1250', '1,250'],
      ['1250', '$1,250'],
      ['12.50', '$ 12.50'],
      ['1250000.75', '1,250,000.75'],
      ['100000', '1,00,000'],
      ['-1250', '-$1,250'],
      ['sw1a1aa', 'SW1A 1AA'],
      ['$40', '40'],
    ]) {
      expect([
        value,
        held,
        onlyFormatted(held as string, value as string),
      ]).toEqual([value, held, true])
    }
  })

  it('does not accept a value that means something else', () => {
    for (const [value, held] of [
      ['12.50', '1250'],
      ['12,50', '1250'],
      ['1250', '12.50'],
      ['1250', '12,50'],
      ['1250', '1.250'],
      ['1.250', '1,250'],
      ['.5', '5'],
      ['-5', '5'],
      ['\u22125', '5'],
      ['5', '-5'],
      ['5', '(5)'],
      ['5-', '5'],
      ['10 -5', '10 5'],
      ['0.5', '0.5%'],
      ['10-20', '1020'],
      ['03/04/2026', '03042026'],
      ['5551234567', '(555) 123'],
      ['John Smith', 'JohnSmith'],
      ['1 1/2', '11/2'],
      ['$', ''],
    ]) {
      expect([
        value,
        held,
        onlyFormatted(held as string, value as string),
      ]).toEqual([value, held, false])
    }
  })
})
