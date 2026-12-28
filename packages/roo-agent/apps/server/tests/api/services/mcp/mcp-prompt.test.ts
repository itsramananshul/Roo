import { describe, expect, it } from 'bun:test'
import {
  MCP_INSTRUCTIONS,
  mcpInstructionsFor,
} from '../../../../src/api/services/mcp/mcp-prompt'

// External agents (OpenCode, Claude Code, Codex) see only these instructions,
// not Roo's own system prompt, so the verify rule for text entry lives here too.
describe('MCP_INSTRUCTIONS', () => {
  it('tells agents to check entered text and re-fill instead of typing more', () => {
    expect(MCP_INSTRUCTIONS).toContain('Verify every text entry')
    expect(MCP_INSTRUCTIONS).toContain(
      'fill the field once with the complete intended text',
    )
    expect(MCP_INSTRUCTIONS).toContain('instead of typing more')
  })

  it('keeps Auto and Manual instructions word for word', () => {
    expect(mcpInstructionsFor(false)).toBe(MCP_INSTRUCTIONS)
  })

  it('does not tell Full access to pause and ask or wait for a yes', () => {
    const full = mcpInstructionsFor(true)
    expect(full).not.toMatch(
      /pause and ask|wait for explicit user confirmation/i,
    )
    expect(full).toContain('hand that step to the user once')
  })
})
