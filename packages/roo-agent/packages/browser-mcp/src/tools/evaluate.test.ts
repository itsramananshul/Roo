import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { TOOL_LIMITS } from '@roo/shared/constants/limits'
import { evaluate, resolveInlineLimit } from './evaluate'
import { executeTool } from './framework'
import { wrapUntrusted } from './trust-boundary'

function sessionWithEvaluateValue(value: unknown): BrowserSession {
  return {
    pages: {
      getSession: async () => ({
        session: {
          Runtime: {
            evaluate: async () => ({ result: { value } }),
          },
        },
      }),
      getInfo: () => ({ url: 'https://example.com/evaluate' }),
    },
  } as unknown as BrowserSession
}

function sessionWithEvaluateFailure(
  message: string,
  delayMs: number,
): BrowserSession {
  return {
    pages: {
      getSession: async () => ({
        session: {
          Runtime: {
            evaluate: async () => {
              await new Promise((resolve) => setTimeout(resolve, delayMs))
              throw new Error(message)
            },
          },
        },
      }),
      getInfo: () => ({ url: 'https://example.com/evaluate' }),
    },
  } as unknown as BrowserSession
}

function textOf(result: { content?: unknown } | undefined): string {
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
}

async function withRooDir<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'evaluate-test-'))
  process.env.ROO_DIR = rooDir
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

async function withOutputWriteFailure<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.ROO_DIR
  const rooDir = mkdtempSync(join(tmpdir(), 'evaluate-fail-'))
  const filePath = join(rooDir, 'not-a-directory')
  writeFileSync(filePath, 'x')
  process.env.ROO_DIR = filePath
  try {
    return await run()
  } finally {
    restoreRooDir(previous)
    rmSync(rooDir, { recursive: true, force: true })
  }
}

function restoreRooDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.ROO_DIR
  } else {
    process.env.ROO_DIR = previous
  }
}

describe('evaluate tool', () => {
  it('returns null as null', async () => {
    const result = await executeTool(
      evaluate,
      { page: 1, code: 'return document.querySelector("#gone")' },
      { session: sessionWithEvaluateValue(null) },
    )
    expect(textOf(result)).toContain('null')
    expect(textOf(result)).not.toContain('undefined')
    expect(result.structuredContent).toMatchObject({ value: null })
  })

  it('keeps small values inline with the existing structured value', async () => {
    const result = await executeTool(
      evaluate,
      { page: 3, code: 'return document.title' },
      { session: sessionWithEvaluateValue('page-value') },
    )

    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({ page: 3, value: 'page-value' })
    expect(textOf(result)).toContain('page-value')
  })

  it('returns a large value inline when maxChars is raised above it', async () => {
    const value = 'y'.repeat(TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS + 100)
    const result = await executeTool(
      evaluate,
      { page: 3, code: 'return big', maxChars: value.length + 10 },
      { session: sessionWithEvaluateValue(value) },
    )

    // Raising maxChars keeps the value inline instead of spilling to a file.
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({ page: 3, value })
    expect(result.structuredContent).not.toHaveProperty('writtenToFile')
    expect(textOf(result)).toContain(value)
  })

  it('spills huge string results and omits structured value', async () => {
    await withRooDir(async () => {
      const tail = 'tail-marker'
      const value = `${'x'.repeat(TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS + 1)}${tail}`
      const result = await executeTool(
        evaluate,
        { page: 3, code: 'return document.documentElement.outerHTML' },
        { session: sessionWithEvaluateValue(value) },
      )
      const data = result.structuredContent as
        | {
            page: number
            contentLength: number
            writtenToFile: boolean
            path: string
            value?: unknown
          }
        | undefined
      const text = textOf(result)

      expect(result.isError).toBeFalsy()
      expect(data).toMatchObject({
        page: 3,
        writtenToFile: true,
      })
      const path = data?.path
      expect(typeof path).toBe('string')
      if (typeof path !== 'string') throw new Error('expected output path')
      expect(data).not.toHaveProperty('value')
      expect(path.endsWith('.txt')).toBe(true)
      expect(text).toContain(path)
      expect(text).not.toContain(tail)
      const savedContent = readFileSync(path, 'utf8')
      expect(savedContent).toContain(tail)
      expect(data?.contentLength).toBe(savedContent.length)
    })
  })

  it('spills huge object results to a text output file', async () => {
    await withRooDir(async () => {
      const value = {
        html: 'x'.repeat(TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS + 1),
      }
      const result = await executeTool(
        evaluate,
        { page: 3, code: 'return window.__largeObject' },
        { session: sessionWithEvaluateValue(value) },
      )
      const data = result.structuredContent as
        | {
            contentLength: number
            writtenToFile: boolean
            path: string
            value?: unknown
          }
        | undefined

      expect(result.isError).toBeFalsy()
      expect(data).toMatchObject({
        writtenToFile: true,
      })
      const path = data?.path
      expect(typeof path).toBe('string')
      if (typeof path !== 'string') throw new Error('expected output path')
      expect(data).not.toHaveProperty('value')
      expect(path.endsWith('.txt')).toBe(true)
      const savedContent = readFileSync(path, 'utf8')
      expect(savedContent).toContain('"html"')
      expect(data?.contentLength).toBe(savedContent.length)
    })
  })

  it('returns metadata-only structured content when large result writes fail', async () => {
    await withOutputWriteFailure(async () => {
      const value = 'x'.repeat(TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS + 1)
      const result = await executeTool(
        evaluate,
        { page: 3, code: 'return document.body.innerText' },
        { session: sessionWithEvaluateValue(value) },
      )

      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toMatchObject({
        page: 3,
        contentLength: wrapUntrusted(value, 'https://example.com/evaluate')
          .length,
        writtenToFile: false,
        outputWriteFailed: true,
        error: expect.any(String),
      })
      expect(result.structuredContent).not.toHaveProperty('value')
      expect(textOf(result)).toContain('could not be saved')
    })
  })

  it('reports a script stopped at the timeout as still running', async () => {
    const result = await executeTool(
      evaluate,
      { page: 3, code: 'while (true) {}', timeout: 60 },
      { session: sessionWithEvaluateFailure('CDP error: Internal error', 70) },
    )

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(
      'script stopped after 0.06 s: it was still running',
    )
    expect(textOf(result)).not.toContain('Internal error')
  })

  it('passes through an internal error that comes before the timeout', async () => {
    const result = await executeTool(
      evaluate,
      { page: 3, code: 'return 1', timeout: 30_000 },
      { session: sessionWithEvaluateFailure('CDP error: Internal error', 0) },
    )

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Internal error')
    expect(textOf(result)).not.toContain('still running')
  })
})

describe('evaluate has no fixed limit, and Stop terminates the script', () => {
  it('passes no timeout to Chromium unless the agent sets one', async () => {
    const calls: Array<Record<string, unknown>> = []
    const session = {
      pages: {
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: async (params: Record<string, unknown>) => {
                calls.push(params)
                return { result: { value: 1 } }
              },
            },
          },
        }),
        getInfo: () => ({ url: 'https://example.com/evaluate' }),
      },
    } as unknown as BrowserSession
    await executeTool(evaluate, { page: 3, code: 'return 1' }, { session })
    expect('timeout' in (calls[0] ?? {})).toBe(false)
  })

  it('calls Runtime.terminateExecution when the run is stopped', async () => {
    let terminated = 0
    let rejectEvaluate: (error: Error) => void = () => {}
    let handlerResult: unknown
    const session = {
      pages: {
        getSession: async () => ({
          session: {
            Runtime: {
              evaluate: () =>
                new Promise((_, reject) => {
                  rejectEvaluate = reject
                }),
              terminateExecution: async () => {
                terminated++
                rejectEvaluate(new Error('CDP error: Execution was terminated'))
              },
            },
          },
        }),
        getInfo: () => ({ url: 'https://example.com/evaluate' }),
      },
    } as unknown as BrowserSession
    const controller = new AbortController()
    const handler = evaluate
      .handler(
        { page: 3, code: 'while (true) {}' },
        { session, signal: controller.signal },
        undefined as never,
      )
      .then((result) => {
        handlerResult = result
      })
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await handler
    expect(terminated).toBe(1)
    expect(textOf(handlerResult as { content?: unknown })).toMatch(
      /script stopped after [\d.]+ s: it was still running/,
    )
  })
})

describe('resolveInlineLimit', () => {
  it('defaults, raises, and clamps to the ceiling', () => {
    expect(resolveInlineLimit(undefined)).toBe(
      TOOL_LIMITS.INLINE_PAGE_CONTENT_MAX_CHARS,
    )
    expect(resolveInlineLimit(50_000)).toBe(50_000)
    // Above the 200000 ceiling is clamped.
    expect(resolveInlineLimit(10_000_000)).toBe(200_000)
  })
})

describe('evaluate returns when the script opens a dialog', () => {
  it('reports the dialog instead of waiting on a paused page', async () => {
    const listeners: Array<(d: unknown) => void> = []
    const session = {
      Runtime: {
        evaluate: () => {
          for (const l of listeners)
            l({ pageId: 3, type: 'confirm', message: 'Submit?', url: 'x' })
          return new Promise(() => {})
        },
        terminateExecution: async () => {},
      },
    }
    const result = await executeTool(
      evaluate,
      { page: 3, code: 'document.querySelector("button").click()' },
      {
        session: {
          pages: {
            getSession: async () => ({ session }),
            getInfo: () => ({ url: 'https://example.com/evaluate' }),
          },
          pageUi: {
            supported: true,
            pendingDialog: () => undefined,
            onDialog: (_page: number, l: (d: unknown) => void) => {
              listeners.push(l)
              return () => {}
            },
          },
        } as unknown as BrowserSession,
      },
    )
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({ dialogOpen: true })
  })
})
