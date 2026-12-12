import { describe, expect, it } from 'bun:test'
import { baseToolName, describeTool, hostOf, workingHost } from './tool-labels'

describe('describeTool', () => {
  it('says where a page was opened', () => {
    expect(
      describeTool('navigate', { url: 'https://www.amazon.com/s?k=x' }),
    ).toEqual({ icon: 'open', verb: 'Opened', detail: 'amazon.com' })
    expect(describeTool('navigate', { action: 'back' }).verb).toBe('Went back')
  })

  it('describes page actions in plain words', () => {
    expect(describeTool('act', { kind: 'click', ref: 'e12' }).verb).toBe(
      'Clicked on the page',
    )
    expect(describeTool('act', { kind: 'type', text: 'Sensodyne' })).toEqual({
      icon: 'type',
      verb: 'Typed',
      detail: '“Sensodyne”',
    })
    expect(
      describeTool('act', {
        kind: 'fill',
        fields: [
          { ref: 'a', value: '1' },
          { ref: 'b', value: '2' },
        ],
      }).verb,
    ).toBe('Filled in 2 fields')
  })

  it('handles MCP prefixes and coding-agent tools', () => {
    expect(baseToolName('mcp__roo__browser_navigate')).toBe('navigate')
    expect(describeTool('Read', { file_path: '/a/b/notes.md' })).toEqual({
      icon: 'file',
      verb: 'Read',
      detail: 'notes.md',
    })
    expect(describeTool('read', {}).verb).toBe('Read the page')
    expect(describeTool('Bash', { command: 'ls -la' }).detail).toBe('“ls -la”')
  })

  it('falls back to a readable tool name', () => {
    expect(describeTool('tab_groups', {})).toEqual({
      icon: 'other',
      verb: 'Tab groups',
    })
  })
})

describe('hostOf and workingHost', () => {
  it('reduces URLs to a host', () => {
    expect(hostOf('https://www.example.org/a')).toBe('example.org')
    expect(hostOf('')).toBeUndefined()
  })

  it('uses the last opened page', () => {
    expect(
      workingHost([
        { toolName: 'navigate', input: { url: 'https://a.com' } },
        { toolName: 'act', input: { kind: 'click' } },
        { toolName: 'navigate', input: { url: 'https://www.b.com/x' } },
      ]),
    ).toBe('b.com')
    expect(workingHost([])).toBeUndefined()
  })
})

describe('presentTense', () => {
  it('turns a finished step into a running one', () => {
    const { presentTense } = require('./tool-labels')
    expect(presentTense('Clicked on the page')).toBe('Clicking on the page')
    expect(presentTense('Opened')).toBe('Opening')
    expect(presentTense('Tab groups')).toBe('Tab groups')
  })
})
