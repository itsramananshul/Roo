import { describe, expect, it } from 'bun:test'
import { consoleTool } from '@roo/browser-mcp/tools/console'
import { guardReadOnlyCall } from '../../../../src/api/services/mcp/guards/read-only'

describe('read-only mode', () => {
  const call = (args: Record<string, unknown>, readOnly = true) =>
    guardReadOnlyCall(readOnly, 'console', consoleTool.annotations, args)

  it('refuses a logpoint, which runs a script in the page', () => {
    expect(call({ action: 'logpoint' })?.isError).toBe(true)
    expect(call({ action: 'logpoint' }, false)).toBeNull()
  })

  it('still reads the console', () => {
    expect(call({})).toBeNull()
    expect(call({ action: 'read' })).toBeNull()
    expect(call({ action: 'logpoints' })).toBeNull()
  })
})
