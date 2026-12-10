/**
 * An MCP client with no conversation lease gets the workspace compute tools
 * (python, code_check, plot) in a stable workspace of its own. They used to be
 * left out of its catalogue entirely.
 *
 * A real HTTP server and the real MCP client SDK. Calling python needs the
 * managed runtime, so that part runs only when ROO_PYTHON_DIR points at one,
 * or ROO_COMPUTE_INTEGRATION=1 and uv is found (see python-runtime.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { createMcpRoutes } from '../../../src/api/routes/mcp'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import { stopAllKernels } from '../../../src/tools/compute/kernel'
import { MCP_CLIENT_WORKSPACE_ID } from '../../../src/tools/compute/mcp-tools'
import {
  PYTHON_DIR_ENV,
  resolveUv,
} from '../../../src/tools/compute/python-runtime'

const pythonAvailable =
  !!process.env[PYTHON_DIR_ENV] ||
  (process.env.ROO_COMPUTE_INTEGRATION === '1' && !!resolveUv())

describe('unleased MCP clients and the compute tools', () => {
  const previousDir = process.env.ROO_DIR
  let stateDir: string
  let server: ReturnType<typeof Bun.serve>
  let client: Client

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mcp-unleased-'))
    process.env.ROO_DIR = stateDir
    const app = createMcpRoutes({
      browserMcp: new BrowserMcpModule({
        version: '0.0.0-test',
        browserSession: {} as never,
        conversationRuns: { activeRun: () => undefined },
      }),
    })
    server = Bun.serve({ port: 0, fetch: app.fetch })
    client = new Client({ name: 'unleased-test', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}/`),
      ),
    )
  })

  afterAll(async () => {
    stopAllKernels()
    await client?.close().catch(() => {})
    server?.stop(true)
    if (previousDir === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previousDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('lists python, code_check and plot', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name)
    for (const name of ['python', 'code_check', 'plot', 'math', 'cite']) {
      expect(names).toContain(name)
    }
  })

  it('reaches the python tool, in the shared client workspace', async () => {
    const result = (await client.callTool({
      name: 'python',
      arguments: { action: 'wait' },
    })) as CallToolResult
    expect(result.isError).toBeFalsy()
    expect(existsSync(join(stateDir, 'sandbox', MCP_CLIENT_WORKSPACE_ID))).toBe(
      true,
    )
  })

  it.if(pythonAvailable)(
    'runs python code and keeps its state between calls',
    async () => {
      const first = (await client.callTool({
        name: 'python',
        arguments: {
          code: "open('note.txt', 'w').write('kept')\nx = 6 * 7\nx",
        },
      })) as CallToolResult
      const firstText = first.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
      expect(first.isError).toBeFalsy()
      expect(firstText).toContain('42')
      expect(
        existsSync(
          join(stateDir, 'sandbox', MCP_CLIENT_WORKSPACE_ID, 'note.txt'),
        ),
      ).toBe(true)

      const second = (await client.callTool({
        name: 'python',
        arguments: { code: 'x + 1' },
      })) as CallToolResult
      const secondText = second.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
      expect(secondText).toContain('43')
    },
    10 * 60_000,
  )
})
