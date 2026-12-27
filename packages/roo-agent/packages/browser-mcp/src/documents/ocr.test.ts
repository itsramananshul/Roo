import { expect, it } from 'bun:test'
import { layoutOcrLines } from './ocr'

it('lays out OCR boxes into rows and tab-separated columns', () => {
  const text = layoutOcrLines([
    { text: '$20.00', x: 0.8, y: 0.31, width: 0.1, height: 0.04 },
    { text: 'Widget A', x: 0.05, y: 0.3, width: 0.15, height: 0.04 },
    { text: 'Header', x: 0.05, y: 0.1, width: 0.2, height: 0.05 },
  ])
  expect(text).toBe('Header\nWidget A\t$20.00')
})

it('reads two columns of running text column by column', () => {
  const text = layoutOcrLines([
    {
      text: 'The mayor said that the new',
      x: 0.55,
      y: 0.11,
      width: 0.4,
      height: 0.04,
    },
    {
      text: 'The river rose quickly in the',
      x: 0.05,
      y: 0.1,
      width: 0.4,
      height: 0.04,
    },
    {
      text: 'park would open soon after.',
      x: 0.55,
      y: 0.17,
      width: 0.35,
      height: 0.04,
    },
    {
      text: 'night after the heavy rain.',
      x: 0.05,
      y: 0.16,
      width: 0.35,
      height: 0.04,
    },
  ])
  expect(text).toBe(
    [
      'The river rose quickly in the',
      'night after the heavy rain.',
      'The mayor said that the new',
      'park would open soon after.',
    ].join('\n'),
  )
})

it('keeps table rows side by side', () => {
  const text = layoutOcrLines([
    { text: 'Description', x: 0.05, y: 0.1, width: 0.15, height: 0.04 },
    { text: 'Qty', x: 0.6, y: 0.1, width: 0.05, height: 0.04 },
    { text: 'Amount', x: 0.8, y: 0.1, width: 0.1, height: 0.04 },
    { text: 'Widget A', x: 0.05, y: 0.2, width: 0.12, height: 0.04 },
    { text: '2', x: 0.6, y: 0.2, width: 0.02, height: 0.04 },
    { text: '$20.00', x: 0.8, y: 0.2, width: 0.1, height: 0.04 },
  ])
  expect(text).toBe('Description\tQty\tAmount\nWidget A\t2\t$20.00')
})

it('keeps a full-width header and footer around two columns', () => {
  const text = layoutOcrLines([
    { text: 'Daily News', x: 0.05, y: 0.02, width: 0.9, height: 0.04 },
    {
      text: 'The mayor said that the new',
      x: 0.55,
      y: 0.11,
      width: 0.4,
      height: 0.04,
    },
    {
      text: 'The river rose quickly in the',
      x: 0.05,
      y: 0.1,
      width: 0.4,
      height: 0.04,
    },
    {
      text: 'park would open soon after.',
      x: 0.55,
      y: 0.17,
      width: 0.35,
      height: 0.04,
    },
    {
      text: 'night after the heavy rain.',
      x: 0.05,
      y: 0.16,
      width: 0.35,
      height: 0.04,
    },
    {
      text: 'Continued on page two',
      x: 0.05,
      y: 0.3,
      width: 0.9,
      height: 0.04,
    },
  ])
  expect(text).toBe(
    [
      'Daily News',
      'The river rose quickly in the',
      'night after the heavy rain.',
      'The mayor said that the new',
      'park would open soon after.',
      'Continued on page two',
    ].join('\n'),
  )
})

it('keeps a text-heavy table row by row', () => {
  const text = layoutOcrLines([
    { text: 'Term', x: 0.05, y: 0.1, width: 0.05, height: 0.04 },
    { text: 'Explanation', x: 0.55, y: 0.1, width: 0.1, height: 0.04 },
    {
      text: 'The river rose quickly in the',
      x: 0.05,
      y: 0.16,
      width: 0.35,
      height: 0.04,
    },
    {
      text: 'The mayor said that the new',
      x: 0.55,
      y: 0.16,
      width: 0.4,
      height: 0.04,
    },
    {
      text: 'night after the heavy rain.',
      x: 0.05,
      y: 0.22,
      width: 0.35,
      height: 0.04,
    },
    {
      text: 'park would open soon after.',
      x: 0.55,
      y: 0.22,
      width: 0.35,
      height: 0.04,
    },
  ])
  expect(text).toBe(
    [
      'Term\tExplanation',
      'The river rose quickly in the\tThe mayor said that the new',
      'night after the heavy rain.\tpark would open soon after.',
    ].join('\n'),
  )
})
