import { describe, expect, it } from 'bun:test'
import {
  AX_SCRIPT,
  type AxListing,
  classifyAxError,
  formatAxFailure,
  formatListing,
  parseAxListing,
  selectButton,
} from './native-prompt-ax'

/** Shaped like the JXA script's output for an "Add extension?" bubble. */
const EXTENSION_BUBBLE = JSON.stringify({
  name: 'Roo neo',
  prompts: [
    {
      id: 'w2',
      title: '',
      role: 'AXWindow',
      subrole: 'AXDialog',
      texts: [
        'Add "Grammar Helper"?',
        'It can:',
        'Read and change all your data on all websites',
        '  ',
        'It can:',
      ],
      buttons: [
        { title: 'Add extension', enabled: true },
        { title: 'Cancel', enabled: true },
        { title: '', enabled: true },
      ],
    },
    {
      id: 'w3',
      title: '',
      role: 'AXWindow',
      subrole: 'AXUnknown',
      texts: [],
      buttons: [],
    },
    {
      id: 'w1s1',
      title: 'Print',
      role: 'AXSheet',
      subrole: '',
      texts: ['Printer'],
      buttons: [
        { title: 'Print', enabled: false },
        { title: 'Cancel', enabled: true },
        { title: 'Cancel', enabled: true },
      ],
    },
    { id: 'bogus', buttons: [{ title: 'OK' }] },
  ],
})

function listing(): AxListing {
  const parsed = parseAxListing(EXTENSION_BUBBLE)
  if ('kind' in parsed) throw new Error('fixture did not parse')
  return parsed
}

describe('native_prompt parsing', () => {
  it('keeps prompts with content, trims and de-duplicates text', () => {
    const parsed = listing()
    expect(parsed.processName).toBe('Roo neo')
    expect(parsed.prompts.map((p) => p.id)).toEqual(['w2', 'w1s1'])
    expect(parsed.prompts[0]?.texts).toEqual([
      'Add "Grammar Helper"?',
      'It can:',
      'Read and change all your data on all websites',
    ])
    expect(parsed.prompts[0]?.buttons.map((b) => b.title)).toEqual([
      'Add extension',
      'Cancel',
    ])
    expect(formatListing(parsed)).toContain(
      '[w2] AXDialog\n  text: "Add \\"Grammar Helper\\"?"',
    )
  })

  it('maps script errors and unreadable output to failures', () => {
    expect(parseAxListing('{"error":"no-process"}')).toEqual({
      kind: 'no-process',
    })
    expect(parseAxListing('garbage')).toMatchObject({ kind: 'other' })
    expect(formatListing({ processName: 'x', prompts: [] })).toContain(
      'No browser prompts',
    )
  })
})

describe('native_prompt button selection', () => {
  it('selects exactly one enabled button by exact title', () => {
    const picked = selectButton(listing(), 'w2', 'Cancel')
    expect(picked.ok).toBe(true)
  })

  it('refuses partial, ambiguous, disabled or stale matches', () => {
    const l = listing()
    const reason = (r: ReturnType<typeof selectButton>) =>
      r.ok ? '' : r.reason
    expect(reason(selectButton(l, 'w2', 'Add'))).toContain(
      'no button titled exactly "Add"',
    )
    expect(reason(selectButton(l, 'w2', 'add extension'))).toContain(
      'no button titled exactly',
    )
    expect(reason(selectButton(l, 'w1s1', 'Cancel'))).toContain(
      'refusing to guess',
    )
    expect(reason(selectButton(l, 'w1s1', 'Print'))).toContain('disabled')
    expect(reason(selectButton(l, 'w9', 'OK'))).toContain('No prompt w9')
    expect(
      reason(selectButton(l, 'w1s1', 'Print', 'Save password?')),
    ).toContain('List again')
  })
})

describe('native_prompt Accessibility script', () => {
  it('lets a missing Accessibility permission error through', () => {
    const error = new Error(
      'System Events got an error: osascript is not allowed assistive access. (-25211)',
    )
    const fakeEvents = {
      processes: {
        whose: () => [
          {
            windows: () => {
              throw error
            },
            name: () => 'Roo',
          },
        ],
      },
    }
    const run = new Function('Application', `${AX_SCRIPT}\nreturn run;`)(
      (): unknown => fakeEvents,
    ) as (argv: string[]) => string
    let thrown: unknown
    try {
      run(['list', '123'])
    } catch (caught) {
      thrown = caught
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(classifyAxError(String(thrown))).toEqual({ kind: 'accessibility' })
  })
})

describe('native_prompt permission errors', () => {
  it('recognises missing Accessibility and Automation permission', () => {
    expect(
      classifyAxError(
        'execution error: System Events got an error: osascript is not allowed assistive access. (-25211)',
      ),
    ).toEqual({ kind: 'accessibility' })
    expect(
      classifyAxError(
        'execution error: Not authorized to send Apple events to System Events. (-1743)',
      ),
    ).toEqual({ kind: 'automation' })
    // -1719 alone is also "invalid index"; it must not be read as permission.
    expect(classifyAxError('Invalid index. (-1719)').kind).toBe('other')
    expect(formatAxFailure({ kind: 'accessibility' })).toContain(
      'System Settings → Privacy & Security → Accessibility',
    )
  })
})
