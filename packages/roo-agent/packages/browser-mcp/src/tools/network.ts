import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import {
  buildHar,
  filterEntries,
  type NetworkEntry,
  networkCaptureFor,
  startNetworkCapture,
  stopNetworkCapture,
} from './network-capture'
import { writeTempToolOutputFile } from './output-file'
import { getPageMonitor } from './page-monitor'
import { wrapUntrusted } from './trust-boundary'

const BODY_INLINE_MAX_CHARS = 20_000
const BODY_FILE_MAX_CHARS = 5_000_000

function formatEntry(entry: NetworkEntry): string {
  const status = entry.failed
    ? `FAILED ${entry.failed}`
    : entry.status !== undefined
      ? String(entry.status)
      : 'pending'
  const ms =
    entry.endTimestamp !== undefined
      ? ` ${Math.round((entry.endTimestamp - entry.startTimestamp) * 1000)}ms`
      : ''
  const size =
    entry.encodedDataLength !== undefined ? ` ${entry.encodedDataLength}B` : ''
  return `${entry.requestId} ${entry.method} ${status} ${entry.type}${ms}${size} ${entry.url}`
}

export const network = defineTool({
  name: 'network',
  description:
    "Capture a page's network traffic. `start` clears and begins capturing (reload or act on the page afterwards), `list` shows requests (filter by urlContains/type/status/method), `body` returns one response body by requestId (fetch bodies before `stop`), `har` exports a HAR 1.2 file, `stop` ends capture. Authorization, Proxy-Authorization, Cookie and Set-Cookie header values are always redacted.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['start', 'list', 'body', 'har', 'stop']).default('list'),
      urlContains: z.string().optional().describe('list/har: URL substring.'),
      type: z
        .string()
        .optional()
        .describe('list/har: resource type, e.g. "XHR", "Fetch", "Document".'),
      status: z
        .union([z.number().int(), z.enum(['failed', 'error'])])
        .optional()
        .describe(
          'list/har: exact HTTP status, "failed" (network errors) or "error" (failed or >= 400).',
        ),
      method: z.string().optional().describe('list/har: HTTP method.'),
      requestId: z.string().optional().describe('body: request id from list.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe('list: most recent requests to show.'),
    })
    .strict(),
  annotations: { title: 'Inspect network', readOnlyHint: true },
  handler: async (args, ctx) => {
    const monitor = await getPageMonitor(ctx.session, args.page)
    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'

    switch (args.action) {
      case 'start': {
        await startNetworkCapture(monitor)
        return textResult(
          'Network capture started (buffer cleared). Reload or interact with the page, then use list.',
          { page: args.page, active: true },
        )
      }
      case 'stop': {
        const capture = await stopNetworkCapture(monitor)
        return textResult(
          `Network capture stopped; ${capture.order.length} requests kept for list/har.`,
          { page: args.page, active: false, count: capture.order.length },
        )
      }
      case 'list': {
        const capture = networkCaptureFor(monitor)
        const matched = filterEntries(capture, args)
        const shown = matched.slice(-args.limit)
        const head = `${capture.active ? 'Capturing' : 'Not capturing (use action "start")'}; ${matched.length} matching of ${capture.order.length} requests${
          shown.length < matched.length ? ` (showing last ${shown.length})` : ''
        }${capture.dropped ? `; ${capture.dropped} older dropped` : ''}.`
        const lines = shown.map(formatEntry).join('\n')
        return textResult(
          lines ? `${head}\n${wrapUntrusted(lines, origin)}` : head,
          {
            page: args.page,
            active: capture.active,
            count: matched.length,
            requests: shown.map((entry) => ({
              requestId: entry.requestId,
              method: entry.method,
              url: entry.url,
              type: entry.type,
              status: entry.status,
              failed: entry.failed,
              mimeType: entry.mimeType,
            })),
          },
        )
      }
      case 'body': {
        if (!args.requestId) {
          return errorResult('network body: requestId is required.')
        }
        const capture = networkCaptureFor(monitor)
        const entry = capture.entries.get(args.requestId)
        let body: { body: string; base64Encoded: boolean }
        try {
          body = await monitor.session.Network.getResponseBody({
            requestId: args.requestId,
          })
        } catch (error) {
          return errorResult(
            `network body: unavailable for ${args.requestId} (${
              error instanceof Error ? error.message : String(error)
            }). Bodies exist only for finished requests captured while network capture is active.`,
          )
        }
        const header = [
          entry ? `${entry.method} ${entry.status ?? ''} ${entry.url}` : '',
          entry?.mimeType ? `Content-Type: ${entry.mimeType}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        if (body.base64Encoded) {
          const bytes = Math.floor((body.body.length * 3) / 4)
          return textResult(
            `${header}\nBinary body (${bytes} bytes, base64); not shown inline.`,
            {
              page: args.page,
              requestId: args.requestId,
              base64: true,
              bytes,
            },
          )
        }
        const text = body.body
        if (text.length <= BODY_INLINE_MAX_CHARS) {
          return textResult(`${header}\n${wrapUntrusted(text, origin)}`, {
            page: args.page,
            requestId: args.requestId,
            length: text.length,
            writtenToFile: false,
          })
        }
        const path = await writeTempToolOutputFile({
          toolName: 'network-body',
          extension: 'txt',
          content: wrapUntrusted(text.slice(0, BODY_FILE_MAX_CHARS), origin),
        })
        return textResult(
          `${header}\n${wrapUntrusted(text.slice(0, BODY_INLINE_MAX_CHARS), origin)}\n\nBody truncated at ${BODY_INLINE_MAX_CHARS} chars; ${Math.min(text.length, BODY_FILE_MAX_CHARS)} of ${text.length} chars saved to: ${path}`,
          {
            page: args.page,
            requestId: args.requestId,
            length: text.length,
            path,
            writtenToFile: true,
          },
        )
      }
      case 'har': {
        const capture = networkCaptureFor(monitor)
        const entries = filterEntries(capture, args)
        const har = buildHar(entries)
        const path = await writeTempToolOutputFile({
          toolName: 'network',
          extension: 'har',
          content: JSON.stringify(har, null, 2),
        })
        return textResult(
          `HAR 1.2 with ${entries.length} requests (credential headers redacted, no bodies) saved to: ${path}`,
          { page: args.page, count: entries.length, path },
        )
      }
      default:
        return errorResult('network: unsupported action.')
    }
  },
})
