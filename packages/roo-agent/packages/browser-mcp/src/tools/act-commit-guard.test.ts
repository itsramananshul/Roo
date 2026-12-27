import { describe, expect, it } from 'bun:test'
import {
  commitLabel,
  failedBeforeDispatch,
  normalizeCommitLabel,
  REPEAT_COMMIT_CODE,
  repeatRefusal,
  submitKey,
} from './act-commit-guard'
import type { ActionLedgerEntry } from './action-ledger'

describe('commitLabel', () => {
  const commits = [
    'Place order',
    'Place your order',
    'Buy',
    'Buy now',
    'Purchase',
    'Pay',
    'Pay now',
    'Pay $42.10',
    'Complete purchase',
    'Complete order',
    'Complete payment',
    'Confirm',
    'Confirm and pay',
    'Submit',
    'Submit application',
    'Send',
    'Send email',
    'Post',
    'Publish',
    'Tweet',
    'Reply',
    'Book',
    'Book now',
    'Reserve',
    'Donate',
    'Transfer',
    'Send money',
    'Delete',
    'Delete account',
    'Subscribe',
    'Sign up',
    'Sign-up',
    'Register',
    'Create account',
    'Order now',
    'Schedule send',
    '  SEND  ',
    '→ Send ›',
    'Ｓｅｎｄ',
    'Complete booking',
    'Complete your purchase',
    'Complete reservation',
    'Order',
    'Order and pay',
    'Review and pay',
    'Finish and pay',
    'Checkout and pay',
    'Continue to pay',
    'Place bid',
    'Request to book',
    'Remove',
    'Permanently delete',
    'Yes, delete it',
    'Unsubscribe',
    'shopping_cart Buy now',
    'Place your order: $1,204.99, Visa ending in 4242, arriving Tuesday',
  ]
  for (const label of commits) {
    it(`commits: ${JSON.stringify(label)}`, () => {
      expect(commitLabel(label)).toBeDefined()
    })
  }

  const browsing = [
    'Books',
    'Posts',
    'Postal code',
    'PayPal',
    'Payment methods',
    'Sender',
    'Confirmation',
    'Registered users',
    'Booking details',
    'Checkout',
    'Proceed to checkout',
    'Add to cart',
    'Next',
    'Continue',
    'Apply',
    'Search',
    'Sign in',
    'Log in',
    'Subscriptions',
    'Deleted items',
    '',
    '   ',
    // Over the label bound: a sentence, not a button.
    'Send us your feedback about how we can improve this page today',
  ]
  for (const label of browsing) {
    it(`does not commit: ${JSON.stringify(label)}`, () => {
      expect(commitLabel(label)).toBeUndefined()
    })
  }

  it('normalizes case, spacing, hyphens and surrounding symbols', () => {
    expect(normalizeCommitLabel('  Place   YOUR order! ')).toBe(
      'place your order',
    )
    expect(normalizeCommitLabel('Sign-up')).toBe('sign up')
    expect(commitLabel('➤ Send')).toBe('send')
  })

  const translated = [
    'Enviar',
    'Comprar ahora',
    'Eliminar',
    'Senden',
    'Jetzt kaufen',
    'Zahlungspflichtig bestellen',
    'Löschen',
    'Envoyer',
    'Acheter',
    'S’abonner',
    'Se désabonner',
    '送信',
    '送信する',
    'Отправить',
    'إرسال',
    '购买',
    '立即购买',
  ]
  for (const label of translated) {
    it(`commits in another language: ${JSON.stringify(label)}`, () => {
      expect(commitLabel(label)).toBeDefined()
    })
  }
})

describe('submitKey', () => {
  it('recognises Enter and its modified forms', () => {
    expect(submitKey('Enter')).toBe('plain')
    expect(submitKey('Return')).toBe('plain')
    expect(submitKey('Control+Enter')).toBe('modified')
    expect(submitKey('Ctrl+Enter')).toBe('modified')
    expect(submitKey('Meta+Enter')).toBe('modified')
    expect(submitKey('Cmd+Return')).toBe('modified')
  })

  it('ignores every other key', () => {
    expect(submitKey('Shift+Enter')).toBeUndefined()
    expect(submitKey('Control+Shift+Enter')).toBeUndefined()
    expect(submitKey('Tab')).toBeUndefined()
    expect(submitKey('a')).toBeUndefined()
    expect(submitKey('Control+a')).toBeUndefined()
  })
})

describe('repeatRefusal', () => {
  const entry: ActionLedgerEntry = {
    callerId: 'conversation:1',
    key: 'k',
    label: 'Place order',
    site: 'https://shop.example',
    kind: 'click',
    status: 'done',
    startedAt: Date.UTC(2026, 11, 15, 9, 30),
    updatedAt: Date.UTC(2026, 11, 15, 9, 30),
  }

  it('says what was repeated and what to do, with structured facts', () => {
    const result = repeatRefusal(
      'click',
      entry,
      {},
      entry.startedAt + 5 * 60_000,
    )
    expect(result.isError).toBe(true)
    const text = result.content.map((item) => ('text' in item ? item.text : ''))
    expect(text.join('')).toBe(
      'act click was not run: this looks like a repeat of "Place order" on https://shop.example, which this task already started at 2026-12-15 09:30 UTC (5 min ago) and completed. Check the real site first for whether it went through (for example the orders page, the sent folder, or a confirmation message). If it did not go through, call act again with repeat: true. If you cannot tell, ask the user with the ask_user tool.',
    )
    expect(result.structuredContent).toEqual({
      code: REPEAT_COMMIT_CODE,
      label: 'Place order',
      site: 'https://shop.example',
      startedAt: '2026-12-15T09:30:00.000Z',
      status: 'completed',
    })
  })

  it('reports an unconfirmed note and an unattended run', () => {
    const result = repeatRefusal(
      'press',
      { ...entry, status: 'started' },
      { attended: false },
    )
    const text = result.content
      .map((item) => ('text' in item ? item.text : ''))
      .join('')
    expect(text).toContain('and never confirmed.')
    expect(text).toContain('report this step as blocked')
    expect(text).not.toContain('ask_user')
    expect(result.structuredContent).toMatchObject({ status: 'unconfirmed' })
  })
})

describe('failedBeforeDispatch', () => {
  it('knows the errors thrown before any input', () => {
    expect(
      failedBeforeDispatch(new Error('Unknown ref e4; take a new snapshot.')),
    ).toBe(true)
    expect(
      failedBeforeDispatch(
        new Error('Stale ref e4 (button "Send"); take a new snapshot.'),
      ),
    ).toBe(true)
    const covered = new Error('covered')
    covered.name = 'ElementCoveredError'
    expect(failedBeforeDispatch(covered)).toBe(true)
  })

  it('treats anything else as possibly dispatched', () => {
    expect(
      failedBeforeDispatch(new Error('Input.dispatchMouseEvent timed out')),
    ).toBe(false)
    expect(failedBeforeDispatch('boom')).toBe(false)
  })
})
