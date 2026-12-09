/**
 * Finds the language toolchains `code_check` can use. Nothing is installed
 * for the user: Python is Roo's managed runtime, JavaScript/TypeScript run on
 * Bun (bundled with Roo), C/C++ need Apple's command line tools, Java needs a
 * real JDK. Each lookup avoids the macOS stubs that pop up an install dialog
 * (/usr/bin/clang without the command line tools, /usr/bin/java without a
 * JDK) by checking the real install locations instead.
 */

import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function run(command: string, args: string[]): string | undefined {
  try {
    const result = spawnSync(command, args, {
      encoding: 'utf-8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return result.status === 0 ? result.stdout.trim() : undefined
  } catch {
    return undefined
  }
}

/** Bun: the copy bundled with Roo, the running Bun (development), or the user's. */
export function findBun(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string | undefined {
  const home = env.HOME || homedir()
  const candidates = [
    env.ROO_BUN_PATH?.trim(),
    join(dirname(execPath), 'third_party', 'bun'),
    basename(execPath).startsWith('bun') ? execPath : undefined,
    join(home, '.bun', 'bin', 'bun'),
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
  ]
  return candidates.find((path): path is string => !!path && isExecutable(path))
}

export interface ClangToolchain {
  cc: string
  cxx: string
  /** macOS SDK for headers and libraries; undefined off macOS. */
  sdk?: string
}

let clangCache: ClangToolchain | null | undefined

/**
 * clang from the active developer directory (Xcode or the command line
 * tools). `xcode-select -p` fails quietly when neither is installed, unlike
 * the /usr/bin/clang shim, which would open an installer.
 */
export function findClang(
  platform: NodeJS.Platform = process.platform,
): ClangToolchain | undefined {
  if (clangCache !== undefined) return clangCache ?? undefined
  let found: ClangToolchain | undefined
  if (platform === 'darwin') {
    const developer = run('/usr/bin/xcode-select', ['-p'])
    if (developer) {
      for (const bin of [
        join(developer, 'usr', 'bin'),
        join(developer, 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'bin'),
      ]) {
        if (isExecutable(join(bin, 'clang'))) {
          found = {
            cc: join(bin, 'clang'),
            cxx: join(bin, 'clang++'),
            sdk: run('/usr/bin/xcrun', ['--show-sdk-path']),
          }
          break
        }
      }
    }
  } else {
    for (const [cc, cxx] of [
      ['/usr/bin/clang', '/usr/bin/clang++'],
      ['/usr/bin/gcc', '/usr/bin/g++'],
      ['/usr/bin/cc', '/usr/bin/c++'],
    ]) {
      if (isExecutable(cc) && isExecutable(cxx)) {
        found = { cc, cxx }
        break
      }
    }
  }
  clangCache = found ?? null
  return found
}

export interface JavaToolchain {
  home: string
  java: string
  javac: string
}

/** A JDK (javac present): JAVA_HOME, else /usr/libexec/java_home on macOS. */
export function findJdk(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): JavaToolchain | undefined {
  const homes = [env.JAVA_HOME?.trim()]
  if (platform === 'darwin' && existsSync('/usr/libexec/java_home')) {
    homes.push(run('/usr/libexec/java_home', []))
  }
  for (const home of homes) {
    if (!home) continue
    const javac = join(home, 'bin', 'javac')
    const java = join(home, 'bin', 'java')
    if (isExecutable(javac) && isExecutable(java)) return { home, java, javac }
  }
  return undefined
}

/** Test seam: forget cached lookups. */
export function resetToolchainCache(): void {
  clangCache = undefined
}
