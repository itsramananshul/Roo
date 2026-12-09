import { describe, expect, it } from 'bun:test'
import { parseGoalCommand } from './goal-command'

describe('parseGoalCommand', () => {
  it('reads a standing objective', () => {
    expect(parseGoalCommand('/goal finish the invoice export')).toEqual({
      kind: 'set',
      goal: 'finish the invoice export',
    })
  })

  it('accepts the command with extra whitespace and any case', () => {
    expect(parseGoalCommand('  /GOAL   book the cheapest flight  ')).toEqual({
      kind: 'set',
      goal: 'book the cheapest flight',
    })
  })

  it('keeps multi-line goals', () => {
    expect(parseGoalCommand('/goal line one\nline two')).toEqual({
      kind: 'set',
      goal: 'line one\nline two',
    })
  })

  it('clears with an off word', () => {
    for (const word of ['off', 'clear', 'stop', 'none', 'CANCEL']) {
      expect(parseGoalCommand(`/goal ${word}`)).toEqual({ kind: 'clear' })
    }
  })

  it('reports status for a bare command', () => {
    expect(parseGoalCommand('/goal')).toEqual({ kind: 'status' })
    expect(parseGoalCommand('/goal   ')).toEqual({ kind: 'status' })
  })

  it('leaves ordinary text and lookalikes alone', () => {
    expect(parseGoalCommand('goal setting tips')).toBeUndefined()
    expect(parseGoalCommand('/goals are fine')).toBeUndefined()
    expect(parseGoalCommand('please /goal this')).toBeUndefined()
    expect(parseGoalCommand('')).toBeUndefined()
  })
})
