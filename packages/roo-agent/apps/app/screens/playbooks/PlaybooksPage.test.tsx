import { describe, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const idle = { mutate: () => {}, reset: () => {}, isPending: false }

mock.module('react-router', () => ({
  useNavigate: () => () => {},
}))
mock.module('./RecordDemonstration', () => ({
  RecordDemonstration: () => null,
}))
mock.module('@/modules/chat/pending-home-message', () => ({
  stagePendingHomeMessage: () => 'token',
}))
mock.module('@/modules/playbooks/playbooks.hooks', () => ({
  usePlaybooks: () => ({
    playbooks: [
      {
        id: 'p1',
        name: 'Download the monthly invoice from the supplier portal and send it to accounting',
        description: 'Fetch the invoice and send it on.',
        kind: 'skill',
        useCount: 2,
      },
      {
        id: 'p2',
        name: 'Open invoices first',
        description: '',
        kind: 'site',
        domain: 'my-company-ai-foundry-eastus2.cognitiveservices.azure.com',
        useCount: 0,
      },
    ],
    isLoading: false,
    error: null,
    updatePlaybook: idle,
    deletePlaybook: idle,
  }),
}))

const { PlaybooksPage } = await import('./PlaybooksPage')

describe('PlaybooksPage', () => {
  it('wraps a long site label and gives the row a line for its buttons when narrow', () => {
    const html = renderToStaticMarkup(createElement(PlaybooksPage))
    expect(html).toContain('Download the monthly invoice')
    expect(html).toContain(
      'my-company-ai-foundry-eastus2.<wbr/>cognitiveservices.<wbr/>azure.<wbr/>com',
    )
    expect(html).toContain('whitespace-normal')
    expect(html).toContain('max-w-full')
    expect(html).toContain('wrap-anywhere')
    expect(html).toContain('flex-[1_1_12rem]')
    expect(html).toContain('ml-auto')
    expect(html).toContain('flex-wrap')
  })
})
