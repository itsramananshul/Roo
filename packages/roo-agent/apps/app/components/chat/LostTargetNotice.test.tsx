/** Pins what an old chat says once the agent or model it used was deleted. */

import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LostTargetNotice } from './LostTargetNotice'

describe('LostTargetNotice', () => {
  it('says that the agent is gone and who answers now', () => {
    const html = renderToStaticMarkup(
      <LostTargetNotice kind="acp" answeredBy="Claude Code" />,
    )
    expect(html).toContain('The agent this chat used was deleted')
    expect(html).toContain('Claude Code will answer from now on.')
    expect(html).toContain('pick it at the top')
    expect(html).toContain('role="status"')
  })

  it('says model for a deleted model', () => {
    const html = renderToStaticMarkup(
      <LostTargetNotice kind="llm" answeredBy="GPT" />,
    )
    expect(html).toContain('The model this chat used was deleted')
  })
})
