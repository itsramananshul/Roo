import { describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'
import { REMOTE_MARKDOWN_SCRIPT } from '../../../src/api/remote/mobile-markdown'
import { REMOTE_MOBILE_PAGE } from '../../../src/api/remote/mobile-page'
import { REMOTE_STREAM_SCRIPT } from '../../../src/api/remote/mobile-stream'

function scripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
}

describe('phone page document', () => {
  it('ships scripts that compile, with the shared renderers inlined', () => {
    const bodies = scripts(REMOTE_MOBILE_PAGE)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain(REMOTE_MARKDOWN_SCRIPT)
    expect(bodies[0]).toContain(REMOTE_STREAM_SCRIPT)
    for (const body of bodies) {
      expect(() => new Function(body)).not.toThrow()
    }
  })

  it('labels the message key as Enter, matching the new line it adds', () => {
    const textarea =
      REMOTE_MOBILE_PAGE.match(/<textarea id="input"[^>]*>/)?.[0] ?? ''
    expect(textarea).toContain('enterkeyhint="enter"')
    expect(textarea).not.toContain('enterkeyhint="send"')
  })

  it('keeps inputs at 16px or more so iOS does not zoom on focus', () => {
    for (const rule of REMOTE_MOBILE_PAGE.matchAll(
      /(?:input|textarea)[^{}]*\{([^}]*)\}/g,
    )) {
      const size = /font-size:(\d+(?:\.\d+)?)px/.exec(rule[1])
      if (size) expect(Number(size[1])).toBeGreaterThanOrEqual(16)
    }
    expect(REMOTE_MOBILE_PAGE).toContain('body{font:16px/1.5 var(--font);')
  })

  it('lets nothing but its own boxes scroll sideways', () => {
    expect(REMOTE_MOBILE_PAGE).toMatch(
      /\.scroller\{[^}]*overflow-y:auto;overflow-x:hidden/,
    )
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.md-code pre\{[^}]*overflow-x:auto/)
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.md-table\{[^}]*overflow-x:auto/)
    expect(REMOTE_MOBILE_PAGE).toMatch(/\.parts\{[^}]*overflow-wrap:anywhere/)
  })

  it('uses the narrower of its own and the chat’s saved access mode', () => {
    const cut = (from: string, to: string) => {
      const start = REMOTE_MOBILE_PAGE.indexOf(from)
      return REMOTE_MOBILE_PAGE.slice(
        start,
        REMOTE_MOBILE_PAGE.indexOf(to, start) + to.length,
      )
    }
    const source = `${cut('var ACCESS = [', '];')}\n${cut('function narrowerAccess(', '\n  }')}`
    const narrower = new Function(`${source}\nreturn narrowerAccess;`)() as (
      a?: string,
      b?: string,
    ) => string | undefined
    expect(narrower('full', 'manual')).toBe('manual')
    expect(narrower('auto', 'full')).toBe('auto')
    expect(narrower(undefined, 'auto')).toBe('auto')
    expect(narrower('full', undefined)).toBe('full')
    expect(narrower(undefined, undefined)).toBeUndefined()
    expect(REMOTE_MOBILE_PAGE).toContain(
      'S.access = narrowerAccess(validAccess(choice.access), validAccess(conv && conv.accessMode)) || defaultAccess();',
    )
  })

  it('shows a whole question, and no Approve for one that is cut off', () => {
    const start = REMOTE_MOBILE_PAGE.indexOf('function renderAsks(')
    const source = REMOTE_MOBILE_PAGE.slice(
      start,
      REMOTE_MOBILE_PAGE.indexOf('async function answerAsk(', start),
    )
    const box = { innerHTML: '', classList: { toggle: () => {} } }
    const render = new Function(
      'box',
      `var asksKey = '', asksSeen = {}, S = {}, ICON = {}, navigator = {};
       var $ = function(){ return box; }, keepBottom = function(){};
       var esc = String, askLabel = String;
       ${source}
       return renderAsks;`,
    )(box) as (requests: unknown[]) => void
    const question = `echo ${'x'.repeat(5_000)} end`
    const approval = { id: 'a', kind: 'approval', question }
    render([approval])
    // Places to break in it, or the phone stands still while it wraps the text.
    expect(box.innerHTML.split('<wbr>').length).toBeGreaterThan(9)
    const shown = box.innerHTML.replaceAll('<wbr>', '')
    expect(shown).toContain(question)
    expect(shown.indexOf('data-act="approve"')).toBeGreaterThan(
      shown.indexOf(question),
    )
    render([{ ...approval, id: 'b', incomplete: true }])
    expect(box.innerHTML).toContain('data-act="deny"')
    expect(box.innerHTML).not.toContain('data-act="approve"')
    expect(box.innerHTML).toContain('so it cannot be approved')
  })

  it('keeps a half-typed answer when another card or question changes', () => {
    const start = REMOTE_MOBILE_PAGE.indexOf('function renderAsks(')
    const source = REMOTE_MOBILE_PAGE.slice(
      start,
      REMOTE_MOBILE_PAGE.indexOf('async function answerAsk(', start),
    )
    const { document } = parseHTML('<body><div id="asks"></div></body>')
    const rawBox = document.getElementById('asks') as unknown as HTMLElement
    const box = {
      querySelector: (selector: string) => rawBox.querySelector(selector),
      querySelectorAll: (selector: string) => rawBox.querySelectorAll(selector),
      classList: rawBox.classList,
      get innerHTML() {
        return rawBox.innerHTML
      },
      // Browsers drop one newline right after a <textarea> start tag.
      set innerHTML(html: string) {
        rawBox.innerHTML = html.replace(/(<textarea\b[^>]*>)\n/g, '$1')
      },
    } as unknown as HTMLElement
    const render = new Function(
      'box',
      `var asksKey = '', asksSeen = {}, asksDraft = {}, S = {current: 'c1'}, ICON = {ask: ''}, navigator = {};
       var $ = function(){ return box; }, keepBottom = function(){};
       var esc = String, askLabel = String;
       ${source}
       return renderAsks;`,
    )(box) as (requests: unknown[]) => void
    const question = (id: string, text: string) => ({
      id,
      conversationId: 'c1',
      kind: 'question',
      question: text,
      choices: [id === 'q1' ? 'Yes' : 'No'],
      createdAt: 1,
    })
    const typed = '12 Long Street, third floor'
    render([question('q1', 'First?'), question('q2', 'Second?')])
    const areas = box.querySelectorAll('textarea')
    ;(areas[0] as unknown as HTMLTextAreaElement).value = 'draft for q1'
    const second = areas[1] as unknown as HTMLTextAreaElement
    second.value = typed
    // The first question is answered: only the second card is rebuilt.
    render([question('q2', 'Second?')])
    expect(box.querySelector('textarea')?.value).toBe(typed)
    // A third question arrives while the answer is still half typed.
    render([question('q2', 'Second?'), question('q3', 'Third?')])
    expect(box.querySelectorAll('textarea')[0]?.value).toBe(typed)
    // A leading newline is part of the draft, not HTML parser whitespace.
    const leading = '\nfirst line\nsecond line'
    ;(
      box.querySelectorAll('textarea')[0] as unknown as HTMLTextAreaElement
    ).value = leading
    render([
      question('q2', 'Second?'),
      question('q3', 'Third?'),
      question('q4', 'Fourth?'),
    ])
    expect(box.querySelectorAll('textarea')[0]?.value).toBe(leading)
    // A draft for a question no longer open is forgotten.
    render([question('q2', 'Second?')])
    render([question('q1', 'First?'), question('q2', 'Second?')])
    expect(box.querySelectorAll('textarea')[0]?.value).toBe('')
  })

  it('keeps the bearer token out of URLs', () => {
    expect(REMOTE_MOBILE_PAGE).not.toMatch(/[?&]token=/)
    expect(REMOTE_MOBILE_PAGE).toContain(
      "headers: { authorization: 'Bearer ' + token }",
    )
  })

  it('describes Auto as asking before risky steps, read-only and no shell', () => {
    expect(REMOTE_MOBILE_PAGE).toContain(
      "detail: 'Asks before it sends, buys or deletes; read-only, no shell'",
    )
    expect(REMOTE_MOBILE_PAGE).not.toContain('Browses freely')
  })
})
