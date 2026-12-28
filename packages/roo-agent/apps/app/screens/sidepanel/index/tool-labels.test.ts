import { describe, expect, it } from 'bun:test'
import { baseToolName, describeTool, hostOf, workingHost } from './tool-labels'

describe('describeTool', () => {
  it('says where a page was opened', () => {
    expect(
      describeTool('navigate', { url: 'https://www.amazon.com/s?k=x' }),
    ).toEqual({ icon: 'open', verb: 'Opened', detail: 'amazon.com' })
    expect(describeTool('navigate', { action: 'back' }).verb).toBe('Went back')
  })

  it('says when tabs were opened, closed or shown rather than only checked', () => {
    const label = (args: Record<string, unknown>) => {
      const { verb, detail } = describeTool('tabs', args)
      return detail ? `${verb} ${detail}` : verb
    }
    expect(label({ action: 'close', page: 3 })).toBe('Closed a tab')
    expect(label({ action: 'close', pages: [3, 4] })).toBe('Closed 2 tabs')
    expect(label({ action: 'new', url: 'https://example.com' })).toBe(
      'Opened a new tab on example.com',
    )
    expect(label({ action: 'show', page: 3 })).toBe('Showed you a tab')
    expect(label({ action: 'list' })).toBe('Checked your tabs')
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

  it('reads MCP tools named "<server>: <tool>" like Claude Code does', () => {
    const url = 'https://www.amazon.com/s?k=x'
    expect(describeTool('roo: navigate', { url })).toEqual({
      icon: 'open',
      verb: 'Opened',
      detail: 'amazon.com',
    })
    expect(describeTool('Roo: act', { kind: 'click' }).verb).toBe(
      'Clicked on the page',
    )
    expect(workingHost([{ toolName: 'roo: navigate', input: { url } }])).toBe(
      'amazon.com',
    )
  })

  it('reads the titles Claude Code gives its steps', () => {
    const label = (title: string, input: Record<string, unknown>) => {
      const { verb, detail } = describeTool(title, input)
      return detail ? `${verb} ${detail}` : verb
    }
    const file = { file_path: '/work/docs/n.txt' }
    // While the input still arrives, and in chats saved by older versions.
    expect(label('Terminal', { command: 'git status' })).toBe(
      'Ran “git status”',
    )
    expect(label('Preparing file…', file)).toBe('Wrote n.txt')
    expect(label('Read File', file)).toBe('Read n.txt')
    expect(label('Edit', file)).toBe('Edited n.txt')
    // Once the input is there.
    expect(label('git status', { command: 'git status' })).toBe(
      'Ran “git status”',
    )
    expect(label('ls', { command: 'ls' })).toBe('Ran “ls”')
    expect(label('cat a__read', { command: 'cat a__read\n' })).toBe(
      'Ran “cat a__read”',
    )
    expect(label('Write docs/n.txt', file)).toBe('Wrote n.txt')
    expect(label('Read docs/n.txt (1 - 20)', file)).toBe('Read n.txt')
    expect(label('Edit docs/n.txt', file)).toBe('Edited n.txt')
    expect(label('Find `src` `*.ts`', { path: 'src', pattern: '*.ts' })).toBe(
      'Searched for “*.ts”',
    )
    expect(label('grep -n "foo" src', { path: 'src', pattern: 'foo' })).toBe(
      'Searched for “foo”',
    )
    expect(
      label('Fetch https://www.example.org/a', {
        url: 'https://www.example.org/a',
      }),
    ).toBe('Read example.org')
    expect(label('Search "panda"', { query: 'panda' })).toBe(
      'Searched the web for “panda”',
    )
  })

  it('leaves a title in words as it is', () => {
    expect(describeTool('explore the Foo-Bar API', {}).verb).toBe(
      'Explore the Foo-Bar API',
    )
    expect(describeTool('Preparing file…', {}).verb).toBe('Preparing file…')
    expect(describeTool('Terminal', {}).verb).toBe('Terminal')
  })

  it('reads OpenCode step names and the tool inside execute', () => {
    expect(
      describeTool('execute', {
        code: 'const r = await tools.roo.navigate({page:1,url:"https://example.com"}); return r',
      }),
    ).toEqual({ icon: 'open', verb: 'Opened', detail: 'example.com' })
    expect(
      describeTool('execute', {
        code: "await tools.roo.act({kind: 'click', ref: 'e12'})",
      }),
    ).toEqual({ icon: 'click', verb: 'Clicked on the page' })
    expect(describeTool('shell', { command: 'npm test' })).toEqual({
      icon: 'terminal',
      verb: 'Ran',
      detail: '“npm test”',
    })
    expect(
      describeTool('roo_navigate', { url: 'https://example.com' }),
    ).toEqual({ icon: 'open', verb: 'Opened', detail: 'example.com' })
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
