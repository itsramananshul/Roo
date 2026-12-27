import { describe, expect, it } from 'bun:test'
import {
  addLogpoint,
  decodeVlq,
  fileMatches,
  generatedPositions,
  listLogpoints,
  logpointCondition,
} from './console-logpoints'
import type { PageMonitor } from './page-monitor'

describe('console logpoints', () => {
  it('logs and never pauses', () => {
    const condition = logpointCondition('lp1', 'a, b.c')
    expect(condition).toBe('(console.log("[logpoint lp1]", a, b.c), false)')
    // The condition is a valid expression that evaluates to false.
    const a = 1
    const b = { c: 2 }
    const logs: unknown[][] = []
    const fakeConsole = { log: (...args: unknown[]) => logs.push(args) }
    const run = new Function('console', 'a', 'b', `return ${condition}`)
    expect(run(fakeConsole, a, b)).toBe(false)
    expect(logs).toEqual([['[logpoint lp1]', 1, 2]])
  })

  it('decodes base64 VLQ segments', () => {
    expect(decodeVlq('AAAA')).toEqual([0, 0, 0, 0])
    expect(decodeVlq('SAAS')).toEqual([9, 0, 0, 9])
    expect(decodeVlq('D')).toEqual([-1])
    expect(decodeVlq('gB')).toEqual([16])
  })

  it('maps an original line to generated positions', () => {
    // gen line 0: col 0 -> src0 line0 col0; col 9 -> src0 line0 col9
    // gen line 1: col 2 -> src0 line1 col0; col 4 -> src1 line1 col0
    const map = {
      sources: ['src/a.ts', 'src/b.ts'],
      mappings: 'AAAA,SAAS;EACT,ECAA',
    }
    expect(generatedPositions(map, (s) => fileMatches(s, 'a.ts'), 1)).toEqual([
      { line: 1, column: 2 },
    ])
    expect(
      generatedPositions(map, (s) => fileMatches(s, 'src/b.ts'), 1),
    ).toEqual([{ line: 1, column: 4 }])
    expect(generatedPositions(map, (s) => fileMatches(s, 'c.ts'), 0)).toEqual(
      [],
    )
  })

  it('matches files by path suffix, ignoring query and webpack prefix', () => {
    expect(fileMatches('https://x.test/static/app.js?v=3', 'app.js')).toBe(true)
    expect(fileMatches('webpack://site/./src/cart.ts', 'src/cart.ts')).toBe(
      true,
    )
    expect(fileMatches('webpack://site/src/cart.ts', './src/cart.ts')).toBe(
      true,
    )
    expect(fileMatches('https://x.test/vendor.js', 'app.js')).toBe(false)
  })
})

function fakeDebugger(options: { refuseUrl?: string } = {}) {
  const breakpoints = new Map<string, string>()
  const listeners = new Map<string, (params: unknown) => void>()
  const calls: string[] = []
  let nextId = 1
  const monitor = {
    session: {
      Debugger: {
        enable: async () => {
          calls.push('enable')
        },
        disable: async () => {
          calls.push('disable')
        },
        setSkipAllPauses: async (params: { skip: boolean }) => {
          calls.push(`skipAllPauses:${params.skip}`)
        },
        resume: async () => {
          calls.push('resume')
        },
        setBreakpointByUrl: async (params: {
          url?: string
          lineNumber: number
          columnNumber?: number
        }) => {
          const url = params.url ?? ''
          const key = `${url}:${params.lineNumber}:${params.columnNumber ?? 0}`
          calls.push(`set:${key}`)
          if (url === options.refuseUrl) throw new Error('Refused')
          if (breakpoints.has(key)) {
            throw new Error('Breakpoint at specified location already exists')
          }
          const breakpointId = `bp${nextId++}`
          breakpoints.set(key, breakpointId)
          return { breakpointId, locations: [] }
        },
        removeBreakpoint: async (params: { breakpointId: string }) => {
          calls.push(`remove:${params.breakpointId}`)
          for (const [key, id] of breakpoints) {
            if (id === params.breakpointId) breakpoints.delete(key)
          }
        },
      },
    },
    on: (event: string, handler: (params: unknown) => void) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    markDisabled: () => {},
    setPinned: () => {},
  } as unknown as PageMonitor
  return {
    monitor,
    calls,
    breakpoints,
    emit: (event: string, params: unknown) => listeners.get(event)?.(params),
  }
}

const mapUrl = (() => {
  const map = {
    sources: ['src/cart.ts'],
    mappings: 'AAAA;AACA;AACA;AACA',
  }
  return `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
})()

describe('adding a logpoint after a page reload', () => {
  it('sets one breakpoint per script URL even when the old script is still listed', async () => {
    const fake = fakeDebugger()
    // The first logpoint enables the debugger; scripts parsed after that are tracked.
    await addLogpoint(fake.monitor, {
      file: 'init.js',
      line: 1,
      expression: '"INIT"',
    })
    fake.emit('Debugger.scriptParsed', {
      scriptId: '1',
      url: 'https://shop.test/bundle.js',
      sourceMapURL: mapUrl,
    })
    const first = await addLogpoint(fake.monitor, {
      file: 'src/cart.ts',
      line: 3,
      expression: '"FIRST"',
    })
    expect(first.breakpointIds).toHaveLength(1)
    // Reload: the same URL is parsed again, the old script entry stays.
    fake.emit('Debugger.scriptParsed', {
      scriptId: '2',
      url: 'https://shop.test/bundle.js',
      sourceMapURL: mapUrl,
    })
    const second = await addLogpoint(fake.monitor, {
      file: 'src/cart.ts',
      line: 1,
      expression: '"SECOND"',
    })
    expect(second.breakpointIds).toHaveLength(1)
    expect(listLogpoints(fake.monitor).map((lp) => lp.id)).toEqual([
      'lp1',
      'lp2',
      'lp3',
    ])
    expect(
      fake.calls.filter((call) =>
        call.startsWith('set:https://shop.test/bundle.js'),
      ),
    ).toEqual([
      'set:https://shop.test/bundle.js:2:0',
      'set:https://shop.test/bundle.js:0:0',
    ])
  })

  it("leaves another debugger session's pause alone", async () => {
    const fake = fakeDebugger()
    await addLogpoint(fake.monitor, {
      file: 'app.js',
      line: 1,
      expression: '"LOG"',
    })
    expect(fake.calls).toContain('skipAllPauses:true')
    fake.emit('Debugger.paused', { reason: 'other', hitBreakpoints: ['x'] })
    expect(fake.calls).not.toContain('resume')
  })

  it('removes breakpoints it already set when a later one fails', async () => {
    const fake = fakeDebugger({ refuseUrl: 'https://shop.test/b.js' })
    await addLogpoint(fake.monitor, {
      file: 'init.js',
      line: 1,
      expression: '"INIT"',
    })
    fake.emit('Debugger.scriptParsed', {
      scriptId: '1',
      url: 'https://shop.test/a.js',
      sourceMapURL: mapUrl,
    })
    fake.emit('Debugger.scriptParsed', {
      scriptId: '2',
      url: 'https://shop.test/b.js',
      sourceMapURL: mapUrl,
    })
    await expect(
      addLogpoint(fake.monitor, {
        file: 'src/cart.ts',
        line: 1,
        expression: '"FAIL"',
      }),
    ).rejects.toThrow('Refused')
    expect(
      [...fake.breakpoints.keys()].filter((key) => key.includes('shop.test')),
    ).toEqual([])
    expect(fake.calls).toContain('remove:bp2')
    expect(listLogpoints(fake.monitor).map((lp) => lp.id)).toEqual(['lp1'])
  })
})
