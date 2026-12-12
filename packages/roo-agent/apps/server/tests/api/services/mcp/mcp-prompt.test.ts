import { describe, expect, it } from 'bun:test'
import { MCP_INSTRUCTIONS } from '../../../../src/api/services/mcp/mcp-prompt'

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
})
