import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  missingToolchain,
  runCodeCheck,
} from '../../../src/tools/compute/checker'
import { findJdk } from '../../../src/tools/compute/toolchains'

describe.if(process.platform === 'win32')('code_check on Windows', () => {
  const previous = process.env.ROO_DIR
  let stateDir: string

  beforeAll(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'code-check-'))
    process.env.ROO_DIR = stateDir
  })
  afterAll(async () => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    await rm(stateDir, { recursive: true, force: true })
  })

  // Python, C and Java end lines with CRLF on Windows.
  it('accepts Windows line endings in an exact comparison', async () => {
    const check = (output: string, expected: string) =>
      runCodeCheck(
        {
          language: 'javascript',
          code: `process.stdout.write(${JSON.stringify(output)})`,
          tests: [{ stdin: '', expected_stdout: expected }],
          compare: 'exact',
        },
        { conversationId: 'code-check-windows' },
      )
    expect((await check('42\r\n', '42\n')).text).toContain('1/1 tests passed')
    expect((await check('42\r\n', '42')).text).toContain('0/1 tests passed')
  })

  it('calls a static method on the class', async () => {
    const check = (code: string) =>
      runCodeCheck(
        {
          language: 'javascript',
          code,
          function: 'S.f',
          tests: [{ args: [2], expected: 4 }],
        },
        { conversationId: 'code-check-windows' },
      )
    expect((await check('class S { static f(a){return a*2} }')).text).toContain(
      '1/1 tests passed',
    )
    expect((await check('class S { f(a){return a*2} }')).text).toContain(
      '1/1 tests passed',
    )
  })
})

describe('findJdk on Windows', () => {
  it('finds the JDK in JAVA_HOME', () => {
    const bin = join('C:\\jdk', 'bin')
    const files = [join(bin, 'java.exe'), join(bin, 'javac.exe')]
    const probe = {
      isExecutable: (path: string) => files.includes(path),
      list: () => [],
      realpath: (path: string) => path,
      javaHome: () => undefined,
    }
    const jdk = findJdk({ JAVA_HOME: 'C:\\jdk' }, 'win32', probe)
    expect(jdk?.java).toBe(join(bin, 'java.exe'))
    expect(jdk?.javac).toBe(join(bin, 'javac.exe'))
  })
})

describe('missing toolchains', () => {
  it('names the system the user is on', () => {
    for (const language of ['c', 'cpp', 'java'] as const) {
      const text = missingToolchain(language, 'win32')
      expect(text).toContain('Nothing was run')
      expect(text).not.toMatch(/Mac|macOS|Apple|xcode|brew/)
      expect(missingToolchain(language, 'darwin')).toContain('this Mac')
    }
  })
})
