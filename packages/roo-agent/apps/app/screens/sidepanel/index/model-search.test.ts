import { describe, expect, it } from 'bun:test'
import { filterModels } from './model-search'

const models = [
  { id: 'openai/gpt-5-mini', name: 'GPT-5 mini' },
  { id: 'anthropic/claude-sonnet', name: 'Claude Sonnet', description: 'Fast' },
  { id: 'opencode/big-pickle' },
]

describe('filterModels', () => {
  it('returns every model for an empty query', () => {
    expect(filterModels(models, '  ')).toHaveLength(3)
  })

  it('matches name, id or description without case', () => {
    expect(filterModels(models, 'SONNET').map((m) => m.id)).toEqual([
      'anthropic/claude-sonnet',
    ])
    expect(filterModels(models, 'pickle').map((m) => m.id)).toEqual([
      'opencode/big-pickle',
    ])
    expect(filterModels(models, 'fast').map((m) => m.id)).toEqual([
      'anthropic/claude-sonnet',
    ])
  })

  it('needs every word to match', () => {
    expect(filterModels(models, 'gpt mini').map((m) => m.id)).toEqual([
      'openai/gpt-5-mini',
    ])
    expect(filterModels(models, 'gpt sonnet')).toEqual([])
  })
})
