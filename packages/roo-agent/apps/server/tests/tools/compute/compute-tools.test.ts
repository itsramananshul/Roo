import { describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildServerTools } from '../../../src/api/services/mcp/server-tools'
import { buildComputeToolSet } from '../../../src/tools/compute/ai-sdk-tools'
import {
  hasRoundedInteger,
  outputsMatch,
  valuesMatch,
} from '../../../src/tools/compute/check-compare'
import {
  buildComputeProfile,
  confinedArgv,
  parseResidentKb,
  realDir,
  residentMemoryArgv,
  runLimited,
  sandboxConfinementSupported,
} from '../../../src/tools/compute/confine'
import {
  helperArgv,
  parseHelperOutput,
} from '../../../src/tools/compute/helper'
import { REPLY_MARKER } from '../../../src/tools/compute/helper-source'
import { MCP_CLIENT_WORKSPACE_ID } from '../../../src/tools/compute/mcp-tools'
import {
  guessNamespace,
  lookupCompound,
  pubchemUrl,
} from '../../../src/tools/compute/pubchem'
import {
  lockRequirements,
  PYTHON_LOCK,
  resolveUv,
  validRequirement,
  venvPython,
} from '../../../src/tools/compute/python-runtime'
import {
  findBun,
  findJdk,
  type JdkProbe,
  jdkBinCandidates,
} from '../../../src/tools/compute/toolchains'
import { COMPUTE_TOOL_NAMES } from '../../../src/tools/compute/tools'

describe('compute confinement profile', () => {
  it('denies network and writes, then re-allows the workspace', () => {
    const profile = buildComputeProfile({
      writable: ['/w'],
      readable: ['/rt'],
      denyReadUnder: ['/Users/me'],
    })
    const lines = profile.split('\n')
    const index = (needle: string) => lines.findIndex((l) => l.includes(needle))
    expect(profile).toContain('(deny network*)')
    expect(index('(deny file-write*)')).toBeLessThan(
      index('(allow file-write*'),
    )
    expect(index('(deny file-read*')).toBeLessThan(index('(allow file-read*'))
    // Readable after the deny: the workspace and the runtime.
    const allowRead = profile.slice(profile.indexOf('(allow file-read*'))
    expect(allowRead).toContain('(subpath "/w")')
    expect(allowRead).toContain('(subpath "/rt")')
  })

  it('lets only the installer use the network and skips read limits in Full access', () => {
    const profile = buildComputeProfile({ writable: ['/rt'], network: true })
    expect(profile).not.toContain('network')
    expect(profile).not.toContain('file-read')
  })

  it('escapes quotes in paths', () => {
    expect(buildComputeProfile({ writable: ['/a "b"'] })).toContain(
      '(subpath "/a \\"b\\"")',
    )
  })

  it.skipIf(!sandboxConfinementSupported())(
    'allows metadata for permitted ancestors and protects adjacent files',
    async () => {
      const home = realDir(mkdtempSync(join(tmpdir(), 'roo-compute-sandbox-')))
      try {
        const runtime = join(home, 'roo', 'python')
        const privateFile = join(home, 'private.txt')
        mkdirSync(runtime, { recursive: true })
        writeFileSync(privateFile, 'private fixture')
        const profile = buildComputeProfile({
          writable: [runtime],
          denyReadUnder: [home],
          network: true,
        })
        const run = (...argv: string[]) =>
          runLimited({
            argv: confinedArgv(argv, profile),
            cwd: runtime,
            env: {},
            timeLimitMs: 2_000,
          })

        expect((await run('/usr/bin/stat', join(home, 'roo'))).exitCode).toBe(0)
        expect((await run('/bin/ls', home)).exitCode).not.toBe(0)
        expect((await run('/bin/cat', privateFile)).exitCode).not.toBe(0)
        expect(
          (await run('/usr/bin/touch', join(home, 'outside'))).exitCode,
        ).not.toBe(0)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
  )
})

describe('code_check comparisons', () => {
  it('ignores trailing whitespace by default', () => {
    expect(outputsMatch('3\n', '3', 'lines', 0)).toBe(true)
    expect(outputsMatch('a b', 'a  b', 'lines', 0)).toBe(false)
    expect(outputsMatch('a b', 'a  b\n', 'tokens', 0)).toBe(true)
    expect(outputsMatch('3\n', '3', 'exact', 0)).toBe(false)
  })

  it('compares numbers with a tolerance in float mode', () => {
    expect(outputsMatch('0.333333', '0.3333331', 'float', 1e-6)).toBe(true)
    expect(outputsMatch('0.33', '0.34', 'float', 1e-6)).toBe(false)
    expect(outputsMatch('x 1.0', 'x 1', 'float', 1e-9)).toBe(true)
  })

  it('notices whole numbers that lost digits on the way in', () => {
    expect(hasRoundedInteger(JSON.parse('[[9007199254740993]]'))).toBe(true)
    expect(hasRoundedInteger({ a: 2 ** 60 })).toBe(true)
    expect(hasRoundedInteger([9007199254740991, 0.1, '1e30', null])).toBe(false)
    expect(hasRoundedInteger(undefined)).toBe(false)
  })

  it('compares return values deeply', () => {
    expect(valuesMatch([0, 1], [0, 1], 1e-6)).toBe(true)
    expect(valuesMatch([0, 1], [1, 0], 1e-6)).toBe(false)
    expect(valuesMatch([0, 1], [1, 0], 1e-6, true)).toBe(true)
    expect(valuesMatch(0.3, 0.1 + 0.2, 1e-9)).toBe(true)
    expect(valuesMatch(3, 3.0000001, 1e-6)).toBe(true)
    expect(valuesMatch({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }, 0)).toBe(
      true,
    )
    expect(valuesMatch({ a: 1 }, { a: 1, b: 2 }, 0)).toBe(false)
    expect(valuesMatch(null, null, 0)).toBe(true)
    expect(valuesMatch([[1.0, 2.5]], [[2.5000001, 1]], 1e-6, true)).toBe(false)
  })
})

describe('python runtime', () => {
  it('accepts plain requirements and rejects anything that redirects uv', () => {
    for (const ok of [
      'networkx',
      'statsmodels==0.14.4',
      'scikit-learn>=1.5',
      'requests[socks]',
    ]) {
      expect(validRequirement(ok)).toBe(true)
    }
    for (const bad of [
      '--index-url=http://evil',
      'git+https://x/y',
      './local',
      'pkg @ https://x',
      '-r req.txt',
      'a; rm',
    ]) {
      expect(validRequirement(bad)).toBe(false)
    }
  })

  it('pins every package and hashes only on macOS arm64', () => {
    expect(
      PYTHON_LOCK.every((line) =>
        /^[\w.-]+==[\w.]+ --hash=sha256:[0-9a-f]{64}/.test(line),
      ),
    ).toBe(true)
    expect(lockRequirements('darwin', 'arm64')).toMatchObject({ hashed: true })
    const linux = lockRequirements('linux', 'x64')
    expect(linux.hashed).toBe(false)
    expect(linux.text).not.toContain('--hash')
    expect(linux.text).toContain('numpy==')
  })

  it('finds uv from the override, then next to the server binary', () => {
    const exists = (path: string) =>
      ['/opt/uv', '/app/resources/bin/uv'].includes(path)
    expect(
      resolveUv(
        { ROO_UV_PATH: '/opt/uv', HOME: '/h' },
        '/app/resources/bin/roo-server',
        exists,
      ),
    ).toBe('/opt/uv')
    expect(
      resolveUv({ HOME: '/h' }, '/app/resources/bin/roo-server', exists),
    ).toBe('/app/resources/bin/uv')
    expect(resolveUv({ HOME: '/h' }, '/elsewhere/bun', exists)).toBeUndefined()
  })

  it('looks for uv.exe on Windows', () => {
    const server = join('/app', 'resources', 'bin', 'roo-server.exe')
    const bundled = join('/app', 'resources', 'bin', 'uv.exe')
    const user = join('/h', '.local', 'bin', 'uv.exe')
    expect(
      resolveUv({ HOME: '/h' }, server, (path) => path === bundled, 'win32'),
    ).toBe(bundled)
    expect(
      resolveUv({ HOME: '/h' }, server, (path) => path === user, 'win32'),
    ).toBe(user)
    // A bare `uv` next to the server is not what Windows runs.
    expect(
      resolveUv(
        { HOME: '/h' },
        server,
        (path) => path === join('/app', 'resources', 'bin', 'uv'),
        'win32',
      ),
    ).toBeUndefined()
  })

  it('runs the venv interpreter from Scripts on Windows, bin elsewhere', () => {
    expect(venvPython('/env', 'win32')).toBe(
      join('/env', 'Scripts', 'python.exe'),
    )
    expect(venvPython('/env', 'darwin')).toBe(join('/env', 'bin', 'python'))
  })

  it('finds the Bun bundled beside the server binary on each platform', () => {
    const bin = join('/app', 'resources', 'bin')
    const macBun = join(bin, 'third_party', 'bun')
    const winBun = join(bin, 'third_party', 'bun.exe')
    const has = (target: string) => (path: string) => path === target
    expect(
      findBun({ HOME: '/h' }, join(bin, 'roo-server'), 'darwin', has(macBun)),
    ).toBe(macBun)
    expect(
      findBun(
        { HOME: '/h' },
        join(bin, 'roo-server.exe'),
        'win32',
        has(winBun),
      ),
    ).toBe(winBun)
  })

  it('samples resident memory with ps, or tasklist on Windows', () => {
    expect(residentMemoryArgv(42, 'darwin')).toEqual([
      '/bin/ps',
      '-o',
      'rss=',
      '-p',
      '42',
    ])
    expect(residentMemoryArgv(42, 'win32')[0]).toBe('tasklist')
    expect(residentMemoryArgv(42, 'win32')).toContain('PID eq 42')
    expect(parseResidentKb('  12345\n', 'darwin')).toBe(12345)
    expect(parseResidentKb('', 'darwin')).toBeUndefined()
    expect(
      parseResidentKb(
        '"python.exe","42","Console","1","12,345 K"\r\n',
        'win32',
      ),
    ).toBe(12345)
    // German locale separators.
    expect(
      parseResidentKb('"python.exe","42","Console","1","1.234.567 K"', 'win32'),
    ).toBe(1234567)
    // The process is gone.
    expect(
      parseResidentKb(
        'INFO: No tasks are running which match the specified criteria.',
        'win32',
      ),
    ).toBeUndefined()
  })

  it('reads the helper reply after its marker only', () => {
    expect(parseHelperOutput(`noise\n${REPLY_MARKER}{"text":"1"}\n`)).toEqual({
      text: '1',
    })
    expect(parseHelperOutput('no reply')).toBeUndefined()
  })

  // Windows refuses a command line of more than 32,767 characters.
  it('starts the math and plot helper with a short command line', () => {
    const python = `C:\\${'long folder\\'.repeat(20)}python.exe`
    expect(helperArgv(python).join(' ').length).toBeLessThan(1000)
  })
})

function fakeProbe(options: {
  executables: string[]
  dirs?: Record<string, string[]>
  links?: Record<string, string>
  javaHome?: string
}): JdkProbe {
  return {
    isExecutable: (path) => options.executables.includes(path),
    list: (dir) => options.dirs?.[dir] ?? [],
    realpath: (path) => options.links?.[path] ?? path,
    javaHome: () => options.javaHome,
  }
}

describe('JDK discovery', () => {
  const env = { HOME: '/Users/u' }

  it('tries JAVA_HOME, java_home, Homebrew kegs, then ~/Library/Java', () => {
    const probe = fakeProbe({
      executables: [],
      javaHome: '/Library/Java/JavaVirtualMachines/zulu-21.jdk/Contents/Home',
      dirs: {
        '/opt/homebrew/opt': ['openjdk', 'openjdk@17', 'openjdk@21', 'node'],
        '/Users/u/Library/Java/JavaVirtualMachines': [
          'temurin-17',
          'temurin-25',
        ],
      },
    })
    expect(
      jdkBinCandidates({ ...env, JAVA_HOME: '/jdk' }, 'darwin', probe),
    ).toEqual([
      '/jdk/bin',
      '/Library/Java/JavaVirtualMachines/zulu-21.jdk/Contents/Home/bin',
      '/opt/homebrew/opt/openjdk/bin',
      '/usr/local/opt/openjdk/bin',
      '/opt/homebrew/opt/openjdk@21/bin',
      '/opt/homebrew/opt/openjdk@17/bin',
      '/Users/u/Library/Java/JavaVirtualMachines/temurin-25/Contents/Home/bin',
      '/Users/u/Library/Java/JavaVirtualMachines/temurin-17/Contents/Home/bin',
    ])
  })

  it('finds keg-only Homebrew openjdk and resolves its symlinks', () => {
    const real =
      '/opt/homebrew/Cellar/openjdk/27/libexec/openjdk.jdk/Contents/Home'
    const probe = fakeProbe({
      executables: [
        '/opt/homebrew/opt/openjdk/bin/java',
        '/opt/homebrew/opt/openjdk/bin/javac',
      ],
      links: {
        '/opt/homebrew/opt/openjdk/bin/java': `${real}/bin/java`,
        '/opt/homebrew/opt/openjdk/bin/javac': `${real}/bin/javac`,
      },
    })
    expect(findJdk(env, 'darwin', probe)).toEqual({
      home: real,
      java: `${real}/bin/java`,
      javac: `${real}/bin/javac`,
    })
  })

  it('never returns the /usr/bin launcher stubs', () => {
    const probe = fakeProbe({
      executables: ['/usr/bin/java', '/usr/bin/javac'],
    })
    expect(findJdk({ ...env, JAVA_HOME: '/usr' }, 'darwin', probe)).toBe(
      undefined,
    )
  })

  it('skips a JDK without javac (a JRE)', () => {
    const probe = fakeProbe({ executables: ['/jre/bin/java'] })
    expect(findJdk({ ...env, JAVA_HOME: '/jre' }, 'darwin', probe)).toBe(
      undefined,
    )
  })
})

describe('pubchem queries', () => {
  it('guesses how to read a query', () => {
    expect(guessNamespace('2519')).toBe('cid')
    expect(guessNamespace('C8H10N4O2')).toBe('formula')
    expect(guessNamespace('caffeine')).toBe('name')
    expect(guessNamespace('acetic acid')).toBe('name')
    expect(guessNamespace('CC(=O)O')).toBe('smiles')
  })

  it('puts SMILES in the query string', () => {
    expect(pubchemUrl('smiles', 'C1=CC=CC=C1/C')).toContain(
      '?smiles=C1%3DCC%3DCC%3DC1%2FC',
    )
    expect(pubchemUrl('name', 'acetic acid')).toContain(
      '/compound/name/acetic%20acid/property/',
    )
  })

  it('reads bracketed names and formulas, and plain SMILES', () => {
    expect(guessNamespace('N-(4-hydroxyphenyl)acetamide')).toBe('name')
    expect(
      guessNamespace('1,1,1-trichloro-2,2-bis(4-chlorophenyl)ethane'),
    ).toBe('name')
    expect(guessNamespace('Ca(OH)2')).toBe('formula')
    expect(guessNamespace('Fe^3+')).toBe('formula')
    expect(guessNamespace('CCO')).toBe('smiles')
    expect(guessNamespace('C1CCCCC1')).toBe('smiles')
  })

  it('tries other kinds when a guessed kind finds nothing', async () => {
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('?smiles=')) {
        return new Response('Unable to parse input', { status: 400 })
      }
      if (url.includes('/compound/fastformula/')) {
        const properties = url.includes('Fe%2B3')
          ? [{ CID: 23925, Title: 'Iron(3+)' }]
          : [{ CID: 6096, Title: 'Calcium hydroxide' }]
        return new Response(
          JSON.stringify({ PropertyTable: { Properties: properties } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/compound/name/')) {
        return new Response(
          JSON.stringify({
            PropertyTable: { Properties: [{ CID: 1983, Title: 'Ethanol' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('Not found', { status: 404 })
    }) as typeof fetch
    try {
      const found = await lookupCompound('CCO')
      expect(found.namespace).toBe('name')
      expect(found.compounds[0]?.CID).toBe(1983)
      expect(urls[0]).toContain('?smiles=')
      expect(urls[1]).toContain('/compound/name/')
      const formula = await lookupCompound('Ca(OH)2')
      expect(formula.namespace).toBe('formula')
      expect(urls.at(-1)).toContain('/compound/fastformula/CaH2O2/')
      const iron = await lookupCompound('Fe^3+')
      expect(iron.namespace).toBe('formula')
      expect(iron.compounds[0]?.CID).toBe(23925)
      expect(urls.at(-1)).toContain('/compound/fastformula/Fe%2B3/')
      await expect(lookupCompound('CCO', 'smiles')).rejects.toThrow('400')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('compute tool registration', () => {
  const scope = (conversationId?: string) => ({
    conversationId,
    getBrowserContext: () => undefined,
  })

  it('serves every compute tool over /mcp to a conversation', () => {
    const names = buildServerTools(scope('conv-1'), false).map((t) => t.name)
    for (const name of COMPUTE_TOOL_NAMES) expect(names).toContain(name)
  })

  it('serves every compute tool to unleased clients, and keeps read-only ones', () => {
    const names = buildServerTools(scope(), false).map((t) => t.name)
    for (const name of COMPUTE_TOOL_NAMES) expect(names).toContain(name)
    const readOnly = buildServerTools(scope('conv-1'), true).map((t) => t.name)
    expect(readOnly).toContain('math')
    expect(readOnly).not.toContain('python')
  })

  it('runs unleased clients in a stable workspace of their own', async () => {
    const previous = process.env.ROO_DIR
    const stateDir = mkdtempSync(join(tmpdir(), 'compute-unleased-'))
    process.env.ROO_DIR = stateDir
    try {
      const python = buildServerTools(scope(), false).find(
        (t) => t.name === 'python',
      )
      expect(python).toBeDefined()
      const result = await python?.handler({ action: 'wait' }, {
        signal: new AbortController().signal,
      } as never)
      expect(result?.isError).toBeFalsy()
      expect(
        existsSync(join(stateDir, 'sandbox', MCP_CLIENT_WORKSPACE_ID)),
      ).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.ROO_DIR
      else process.env.ROO_DIR = previous
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('gives the native agent the same tools in every access mode', () => {
    for (const accessMode of ['full', undefined] as const) {
      const tools = buildComputeToolSet({ conversationId: 'c', accessMode })
      expect(Object.keys(tools).sort()).toEqual([...COMPUTE_TOOL_NAMES].sort())
    }
  })
})
