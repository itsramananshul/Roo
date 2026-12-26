/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { addLoopbackToNoProxy } from '../../src/lib/loopback-no-proxy'

describe('addLoopbackToNoProxy', () => {
  it('sets both spellings when there is no list yet', () => {
    const env: Record<string, string | undefined> = {}
    addLoopbackToNoProxy(env)
    expect(env).toEqual({
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
    })
  })

  it("keeps the user's own hosts, whichever spelling they used", () => {
    const upper: Record<string, string | undefined> = {
      NO_PROXY: '.corp.example, localhost',
    }
    addLoopbackToNoProxy(upper)
    expect(upper.NO_PROXY).toBe('.corp.example,localhost,127.0.0.1,::1')
    expect(upper.no_proxy).toBe(upper.NO_PROXY)

    const both: Record<string, string | undefined> = {
      NO_PROXY: 'a.example',
      no_proxy: 'b.example',
    }
    addLoopbackToNoProxy(both)
    expect(both.NO_PROXY).toBe('a.example,127.0.0.1,localhost,::1')
    expect(both.no_proxy).toBe('b.example,127.0.0.1,localhost,::1')
  })

  it('leaves a list that already turns the proxy off for everything', () => {
    const env: Record<string, string | undefined> = { NO_PROXY: '*' }
    addLoopbackToNoProxy(env)
    expect(env).toEqual({ NO_PROXY: '*', no_proxy: '*' })
  })
})

describe('server start behind a proxy', () => {
  it('asks the browser itself, not the proxy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-behind-proxy-'))
    const firstRequest = Promise.withResolvers<string>()
    // Both refuse, so the server stops right after its first step.
    const refuse = (name: string) =>
      Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => {
          firstRequest.resolve(name)
          return new Response(null, { status: 403 })
        },
      })
    const browser = refuse('browser')
    const proxy = refuse('proxy')
    const spare = refuse('server port')
    const serverPort = spare.port
    await spare.stop(true)

    const home = join(dir, 'home')
    mkdirSync(home)
    const configPath = join(dir, 'sidecar.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        ports: { server: serverPort, cdp: browser.port },
        directories: {
          resources: resolve(import.meta.dir, '../../resources'),
          execution: dir,
        },
        flags: {},
        instance: {},
      }),
    )
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ROO_DIR: join(dir, 'roo'),
      HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
      http_proxy: `http://127.0.0.1:${proxy.port}`,
    }
    delete env.NO_PROXY
    delete env.no_proxy
    const server = Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dir, '../../src/index.ts'),
        '--config',
        configPath,
      ],
      {
        cwd: resolve(import.meta.dir, '../..'),
        env,
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )

    try {
      const answeredBy = await Promise.race([
        firstRequest.promise,
        server.exited.then((code) => `nobody, exit code ${code}`),
      ])
      expect(answeredBy).toBe('browser')
    } finally {
      server.kill('SIGKILL')
      await server.exited
      await browser.stop(true)
      await proxy.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
