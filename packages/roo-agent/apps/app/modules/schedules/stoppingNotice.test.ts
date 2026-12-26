import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { toast } from 'sonner'
import { withStoppingNotice } from './stoppingNotice'

const loading = spyOn(toast, 'loading').mockReturnValue('')
const dismiss = spyOn(toast, 'dismiss').mockReturnValue('')

afterEach(() => {
  loading.mockClear()
  dismiss.mockClear()
})

describe('withStoppingNotice', () => {
  it('shows that a slow stop is on its way, until it is done', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const done = withStoppingNotice('run-1', promise)
    await Bun.sleep(700)
    const id = 'stopping-run-1'
    expect(loading.mock.calls).toEqual([
      ['Stopping the scheduled task…', { id }],
    ])
    expect(dismiss).not.toHaveBeenCalled()
    resolve()
    await done
    expect(dismiss).toHaveBeenCalledWith(id)
  })

  it('shows nothing when the run stops at once', async () => {
    await withStoppingNotice('run-1', Promise.resolve())
    await Bun.sleep(700)
    expect(loading).not.toHaveBeenCalled()
  })

  it('goes away and passes the error on when stopping fails', async () => {
    const failed = Promise.reject(new Error('no answer'))
    await expect(withStoppingNotice('run-1', failed)).rejects.toThrow(
      'no answer',
    )
    expect(dismiss).toHaveBeenCalledWith('stopping-run-1')
  })
})
