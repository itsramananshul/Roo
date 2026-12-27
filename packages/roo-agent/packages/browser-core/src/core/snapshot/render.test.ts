import { describe, expect, test } from 'bun:test'
import type { AXNode } from './ax-types'
import { RefMap } from './refs'
import { renderSnapshot } from './render'

function ax(
  nodeId: string,
  role: string,
  opts: Partial<AXNode> & { children?: string[] } = {},
): AXNode {
  const { children, ...rest } = opts
  return {
    nodeId,
    role: { type: 'role', value: role },
    childIds: children,
    ...rest,
  }
}

function name(value: string): AXNode['name'] {
  return { type: 'computedString', value }
}

describe('renderSnapshot', () => {
  test('gives a colour input a ref, so it can be filled', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      // Chromium's own role name; ARIA has none for <input type=color>.
      ax('2', 'ColorWell', { name: name('Accent'), backendDOMNodeId: 101 }),
    ]
    expect(renderSnapshot(nodes, { refs: new RefMap() }).text).toBe(
      '- ColorWell "Accent" [ref=e1]',
    )
  })

  test('renders semantic tree with refs only on actionable nodes', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '6'] }),
      ax('2', 'navigation', { children: ['3'] }),
      ax('3', 'link', { name: name('Home'), backendDOMNodeId: 101 }),
      ax('6', 'main', { children: ['7', '8', '9'] }),
      ax('7', 'heading', {
        name: name('Results'),
        backendDOMNodeId: 110,
        properties: [{ name: 'level', value: { type: 'integer', value: 1 } }],
      }),
      ax('8', 'button', {
        name: name('Load more'),
        backendDOMNodeId: 111,
        properties: [
          { name: 'disabled', value: { type: 'boolean', value: true } },
        ],
      }),
      ax('9', 'generic', { children: ['10'] }),
      ax('10', 'textbox', {
        name: name('Search'),
        backendDOMNodeId: 112,
        value: { type: 'string', value: 'abc' },
      }),
    ]

    const out = renderSnapshot(nodes, { refs: new RefMap() })

    expect(out.text).toBe(
      [
        '- navigation',
        '  - link "Home" [ref=e1]',
        '- main',
        '  - heading "Results" [level=1]',
        '  - button "Load more" [disabled] [ref=e2]',
        '  - textbox "Search" [ref=e3]: "abc"',
      ].join('\n'),
    )
  })

  test('drops unnamed generic wrappers, lifting children to parent depth', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      ax('2', 'generic', { children: ['3'] }),
      ax('3', 'button', { name: name('Go'), backendDOMNodeId: 5 }),
    ]
    expect(renderSnapshot(nodes, { refs: new RefMap() }).text).toBe(
      '- button "Go" [ref=e1]',
    )
  })

  test('reuses refs for same-document backend nodes after insertion', () => {
    const refs = new RefMap()
    const before: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3'] }),
      ax('2', 'button', { name: name('A'), backendDOMNodeId: 1 }),
      ax('3', 'link', { name: name('B'), backendDOMNodeId: 2 }),
    ]
    const after: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['4', '2', '3'] }),
      ax('4', 'button', { name: name('X'), backendDOMNodeId: 3 }),
      ax('2', 'button', { name: name('A'), backendDOMNodeId: 1 }),
      ax('3', 'link', { name: name('B'), backendDOMNodeId: 2 }),
    ]

    const first = renderSnapshot(before, {
      refs,
      documentId: 'main:loader-1',
    })
    refs.beginSnapshot()
    const second = renderSnapshot(after, {
      refs,
      documentId: 'main:loader-1',
    })

    expect(first.text).toBe('- button "A" [ref=e1]\n- link "B" [ref=e2]')
    expect(second.text).toBe(
      [
        '- button "X" [ref=e3]',
        '- button "A" [ref=e1]',
        '- link "B" [ref=e2]',
      ].join('\n'),
    )
  })

  test('marks cursor-augmented non-ARIA nodes actionable', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      ax('2', 'generic', { name: name('Fake button'), backendDOMNodeId: 42 }),
    ]
    const out = renderSnapshot(nodes, {
      refs: new RefMap(),
      cursorHits: new Map([[42, ['onclick']]]),
    })
    expect(out.text).toBe('- generic "Fake button" [ref=e1] [cursor=pointer]')
  })

  test('refs ignored cursor-hit nodes such as images and presentation boxes', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '4'] }),
      ax('2', 'image', {
        ignored: true,
        backendDOMNodeId: 42,
      }),
      ax('4', 'none', {
        ignored: true,
        backendDOMNodeId: 43,
        children: ['5'],
      }),
      ax('5', 'StaticText', { name: name('Open photo') }),
    ]
    const out = renderSnapshot(nodes, {
      refs: new RefMap(),
      cursorHits: new Map([
        [42, ['cursor:pointer']],
        [43, ['cursor:pointer']],
      ]),
    })
    expect(out.text).toBe(
      [
        '- generic [ref=e1] [cursor=pointer]',
        '- generic "Open photo" [ref=e2] [cursor=pointer]',
      ].join('\n'),
    )
  })

  test('shows checked radios and checkboxes (CDP sends a tristate string)', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3', '4'] }),
      ax('2', 'radio', {
        name: name('Blue'),
        backendDOMNodeId: 201,
        properties: [
          { name: 'checked', value: { type: 'tristate', value: 'true' } },
        ],
      }),
      ax('3', 'radio', {
        name: name('Green'),
        backendDOMNodeId: 202,
        properties: [
          { name: 'checked', value: { type: 'tristate', value: 'false' } },
        ],
      }),
      ax('4', 'checkbox', {
        name: name('Some'),
        backendDOMNodeId: 203,
        properties: [
          { name: 'checked', value: { type: 'tristate', value: 'mixed' } },
        ],
      }),
    ]
    const out = renderSnapshot(nodes, { refs: new RefMap() })
    expect(out.text).toBe(
      [
        '- radio "Blue" [checked] [ref=e1]',
        '- radio "Green" [ref=e2]',
        '- checkbox "Some" [indeterminate] [ref=e3]',
      ].join('\n'),
    )
  })

  test('escapes quotes in names', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      ax('2', 'button', { name: name('Say "hi"'), backendDOMNodeId: 1 }),
    ]
    expect(renderSnapshot(nodes, { refs: new RefMap() }).text).toBe(
      '- button "Say \\"hi\\"" [ref=e1]',
    )
  })

  test('reports iframe nodes as stitch points and does not ref them', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3'] }),
      ax('2', 'button', { name: name('Outer'), backendDOMNodeId: 7 }),
      ax('3', 'Iframe', { backendDOMNodeId: 8 }),
    ]
    const out = renderSnapshot(nodes, { refs: new RefMap() })

    expect(out.text).toBe('- button "Outer" [ref=e1]\n- iframe')
    expect(out.iframes).toEqual([{ backendNodeId: 8, lineIndex: 1, depth: 0 }])
  })

  test('stitches frames that carry another role, but not boxes with content', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3', '4', '5'] }),
      ax('2', 'IframePresentational', {
        name: name('Card number'),
        backendDOMNodeId: 8,
      }),
      ax('3', 'dialog', { name: name('Sign in'), backendDOMNodeId: 9 }),
      ax('4', 'PluginObject', { backendDOMNodeId: 10 }),
      ax('5', 'dialog', { backendDOMNodeId: 11, children: ['6'] }),
      ax('6', 'button', { name: name('OK'), backendDOMNodeId: 12 }),
    ]
    const out = renderSnapshot(nodes, { refs: new RefMap() })

    expect(out.text).toBe(
      [
        '- iframe "Card number"',
        '- dialog "Sign in"',
        '- PluginObject',
        '- dialog',
        '  - button "OK" [ref=e1]',
      ].join('\n'),
    )
    expect(out.iframes.map((frame) => frame.backendNodeId)).toEqual([8, 9, 10])
  })

  test('honours baseDepth for spliced child frames', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      ax('2', 'button', { name: name('Inner'), backendDOMNodeId: 1 }),
    ]
    expect(
      renderSnapshot(nodes, { refs: new RefMap(), baseDepth: 2 }).text,
    ).toBe('    - button "Inner" [ref=e1]')
  })

  test('names clickable boxes, items and rows after the text in them', () => {
    const refs = new RefMap()
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3', '6'] }),
      ax('2', 'generic', { backendDOMNodeId: 21, children: ['t2'] }),
      ax('t2', 'StaticText', { name: name(' Inbox ') }),
      ax('3', 'listitem', { backendDOMNodeId: 22, children: ['4', 'p', '5'] }),
      ax('4', 'ListMarker', { name: name('• '), children: ['t4'] }),
      ax('t4', 'StaticText', { name: name('• ') }),
      ax('p', 'paragraph', { children: ['tp'] }),
      ax('tp', 'StaticText', { name: name('Forever') }),
      ax('5', 'button', {
        name: name('Undo'),
        backendDOMNodeId: 23,
        children: ['t5'],
      }),
      ax('t5', 'StaticText', { name: name('Undo') }),
      ax('6', 'generic', { backendDOMNodeId: 24, children: ['t6'] }),
      ax('t6', 'StaticText', { name: name('long '.repeat(50)) }),
    ]
    const out = renderSnapshot(nodes, {
      refs,
      cursorHits: new Map([21, 22, 24].map((id) => [id, ['onclick']])),
    })
    const lines = out.text.split('\n')
    expect(lines.slice(0, 4)).toEqual([
      '- generic "Inbox" [ref=e1] [cursor=pointer]',
      '- listitem "Forever" [ref=e2] [cursor=pointer]',
      '  - ListMarker "• "',
      '  - paragraph',
    ])
    expect(refs.get('e1')).toMatchObject({ name: 'Inbox', nameFromText: true })
    expect(refs.get('e3')).not.toHaveProperty('nameFromText')
    expect(refs.get('e4')?.name.length).toBeLessThanOrEqual(100)
  })

  test('keeps a nameless generic when it is cursor-interactive', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2'] }),
      ax('2', 'generic', { backendDOMNodeId: 9 }),
    ]
    const out = renderSnapshot(nodes, {
      refs: new RefMap(),
      cursorHits: new Map([[9, ['cursor:pointer']]]),
    })
    expect(out.text).toBe('- generic [ref=e1] [cursor=pointer]')
  })

  test('shows numeric values of number fields, date parts and sliders', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3', '4', '5'] }),
      ax('2', 'spinbutton', {
        name: name('Quantity'),
        backendDOMNodeId: 301,
        value: { type: 'number', value: 3 },
      }),
      ax('3', 'spinbutton', {
        name: name('Day'),
        backendDOMNodeId: 302,
        value: { type: 'number', value: 7 },
      }),
      ax('4', 'slider', {
        name: name('Volume'),
        backendDOMNodeId: 303,
        value: { type: 'number', value: 80 },
      }),
      ax('5', 'textbox', {
        name: name('Note'),
        backendDOMNodeId: 304,
        value: { type: 'string', value: 'hi' },
      }),
    ]
    expect(renderSnapshot(nodes, { refs: new RefMap() }).text).toBe(
      [
        '- spinbutton "Quantity" [ref=e1]: "3"',
        '- spinbutton "Day" [ref=e2]: "7"',
        '- slider "Volume" [ref=e3]: "80"',
        '- textbox "Note" [ref=e4]: "hi"',
      ].join('\n'),
    )
  })

  test('shows whether a toggle button is pressed', () => {
    const nodes: AXNode[] = [
      ax('1', 'RootWebArea', { children: ['2', '3', '4'] }),
      ax('2', 'button', {
        name: name('Mute'),
        backendDOMNodeId: 211,
        properties: [
          { name: 'pressed', value: { type: 'boolean', value: true } },
        ],
      }),
      ax('3', 'button', {
        name: name('Bold'),
        backendDOMNodeId: 212,
        properties: [
          { name: 'pressed', value: { type: 'boolean', value: false } },
        ],
      }),
      ax('4', 'button', {
        name: name('Some'),
        backendDOMNodeId: 213,
        properties: [
          { name: 'pressed', value: { type: 'tristate', value: 'mixed' } },
        ],
      }),
    ]
    const out = renderSnapshot(nodes, { refs: new RefMap() })
    expect(out.text).toBe(
      [
        '- button "Mute" [pressed] [ref=e1]',
        '- button "Bold" [ref=e2]',
        '- button "Some" [indeterminate] [ref=e3]',
      ].join('\n'),
    )
  })
})
