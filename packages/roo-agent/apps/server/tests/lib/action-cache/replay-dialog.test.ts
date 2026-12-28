/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import { replayPage } from './replay-page.test-support'

const BUTTONS = { delete: 'Remove', refresh: 'Refresh' }

describe('a replay step that opens a dialog', () => {
  it('goes on after that step instead of doing it again', async () => {
    const people = ['Alice', 'Bob']
    const done: string[] = []
    const list = await replayPage(
      BUTTONS,
      ['delete', 'refresh'],
      async (id, confirm) => {
        if (id === 'refresh') done.push('refreshed')
        else if (await confirm(`Delete ${people[0]}?`)) {
          done.push(`deleted ${people.shift()}`)
        }
      },
    )

    const first = await list.replay()
    expect(first.text).toContain('Replay did step 1 (click button "Remove")')
    expect(first.text).toContain('"Delete Alice?"')
    expect(first.text).toContain('resumeFrom=2')
    expect(first.text).not.toContain('repeat the call')
    expect(first.structured).toMatchObject({
      replay: { completed: false, stoppedAt: { step: 1, reason: 'dialog' } },
    })
    // Answering the dialog is no new step of the playbook.
    expect(list.recorder.isRecording('c1')).toBe(false)

    list.answer(true)
    await Bun.sleep(400)
    // The call that returned does nothing more by itself.
    expect(done).toEqual(['deleted Alice'])

    const second = await list.replay({ resumeFrom: 2 })
    expect(second.structured).toMatchObject({ replay: { completed: true } })
    expect(done).toEqual(['deleted Alice', 'refreshed'])
  })

  it('removes a step that no longer applies when resuming after it', async () => {
    const done: string[] = []
    const list = await replayPage(
      { banner: 'Close banner', report: 'Open report' },
      ['banner', 'report'],
      (id) => {
        done.push(id)
      },
    )
    list.document.getElementById('banner')?.remove()

    const first = await list.replay()
    expect(first.structured).toMatchObject({
      replay: { stoppedAt: { step: 1, reason: 'needs_model' } },
    })
    expect(first.text).toContain('resumeFrom=2')

    const second = await list.replay({ resumeFrom: 2 })
    expect(second.structured).toMatchObject({ replay: { completed: true } })
    expect(done).toEqual(['report'])

    const recording = list.recorder.current('c1')
    if (!recording) throw new Error('expected a recording')
    await list.recorder.finish(recording, true)
    list.recorder.start('c1')

    const nextRun = await list.replay()
    expect(nextRun.structured).toMatchObject({
      replay: { total: 1, completed: true },
    })
    expect(done).toEqual(['report', 'report'])
  })

  it('does not advise resuming past the last step of a playbook', async () => {
    const list = await replayPage({ next: 'Next' }, [], async () => {}, {
      actions: [
        {
          kind: 'click',
          locator: {
            role: 'button',
            name: 'Next',
            css: '#next',
            urlPattern: 'https://shop.example/list',
          },
        },
        {
          kind: 'fill',
          locator: {
            role: 'textbox',
            name: 'Password',
            css: '#pw',
            urlPattern: 'https://shop.example/list',
            sensitive: true,
          },
          value: null,
          secret: true,
        },
      ],
    })
    const result = await list.replay()
    expect(result.structured).toMatchObject({
      replay: { stoppedAt: { step: 2, reason: 'needs_value' } },
    })
    expect(result.text).not.toContain('resumeFrom=3')
    expect(result.text).toContain('last step')
    const full = await list.replay({}, { fullAccess: true })
    expect(full.text).not.toMatch(/ask the user/i)
    expect(full.text).toContain('value this request gives')
  })

  it('does not advise resuming past the last step of a recipe', async () => {
    const list = await replayPage({}, [], async () => {}, {
      actions: [
        {
          kind: 'click',
          locator: {
            role: 'button',
            name: 'Send',
            css: '#send',
            urlPattern: 'https://shop.example/list',
          },
        },
      ],
    })
    const result = await list.replay({ recipe: 'r1' })
    expect(result.structured).toMatchObject({
      replay: { stoppedAt: { step: 1, reason: 'needs_confirmation' } },
    })
    expect(result.text).not.toContain('resumeFrom=2')
    expect(result.text).toContain('last step')
  })

  it('does the same for a site recipe', async () => {
    const steps = ['delete', 'refresh']
    const list = await replayPage(BUTTONS, steps, async (id, confirm) => {
      if (id === 'refresh') await confirm('Refresh now?')
    })
    const { text } = await list.replay({ recipe: 'r1', resumeFrom: 2 })
    expect(text).toContain('Replay did step 2 (click button "Refresh")')
    expect(text).toContain('That was the last step')
    // The recipe still fits the site.
    expect(list.outcomes).toEqual(['used'])
  })

  it('says that a step was not done when the dialog was there before', async () => {
    const done: string[] = []
    const list = await replayPage(BUTTONS, ['refresh'], (id, confirm) => {
      if (id === 'delete') void confirm('Stay?')
      else done.push(id)
    })
    await list.session.input(list.page).click('delete')
    const { text } = await list.replay()
    expect(text).toContain('Stopped before step 1')
    expect(text).toContain('resumeFrom=1')
    expect(done).toEqual([])
  })

  it('does not count a recipe replay stopped by the user as a failure', async () => {
    const list = await replayPage({ refresh: 'Refresh' }, ['refresh'], () => {})
    const controller = new AbortController()
    const running = list
      .replay({ recipe: 'r1' }, { signal: controller.signal })
      .catch((error) => error)
    await Bun.sleep(30)
    controller.abort()
    await running
    await Bun.sleep(300)
    expect(list.outcomes).toEqual([])
  })
})
