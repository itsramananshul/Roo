import { describe, expect, it } from 'bun:test'
import { serverError } from './server-error'

const response = (status: number, body: unknown) => ({
  status,
  json: async () => body,
})

describe('serverError', () => {
  it('uses the message a route wrote', async () => {
    const error = await serverError(response(404, { error: 'Unknown note' }))
    expect(error.message).toBe('Unknown note')
  })

  // What the server's request validator answers with: the issues are a JSON
  // string inside an object, which used to reach the page as "[object Object]".
  it('unwraps the reason from a refused value', async () => {
    const error = await serverError(
      response(400, {
        success: false,
        error: {
          name: 'ZodError',
          message: JSON.stringify([
            {
              code: 'custom',
              path: ['scope'],
              message: 'Scope must be a website host such as "github.com"',
            },
          ]),
        },
      }),
    )
    expect(error.message).toBe(
      'Scope must be a website host such as "github.com"',
    )
  })

  it('falls back to the status when there is no readable reason', async () => {
    for (const body of [
      {},
      null,
      { error: {} },
      { error: { message: '[]' } },
    ]) {
      const error = await serverError(response(500, body))
      expect(error.message).toBe('Request failed with status 500')
    }
    const unreadable = await serverError({
      status: 502,
      json: () => Promise.reject(new Error('not json')),
    })
    expect(unreadable.message).toBe('Request failed with status 502')
  })
})
