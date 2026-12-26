/**
 * Finds the language toolchains `code_check` can use. Nothing is installed
 * for the user: Python is Roo's managed runtime, JavaScript/TypeScript run on
 * Bun (bundled with Roo), C/C++ need Apple's command line tools, Java needs a
 * real JDK. Each lookup avoids the macOS stubs that pop up an install dialog
 * (/usr/bin/clang without the command line tools, /usr/bin/java without a
 * JDK) by checking the real install locations instead.
 */

import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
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

/**
 * Bun: the copy bundled with Roo (resources/bin/third_party/bun, bun.exe on
 * Windows, beside the server binary), the running Bun (development), or the
 * user's.
 */
export function findBun(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = isExecutable,
): string | undefined {
  const home = env.HOME || homedir()
  const bun = platform === 'win32' ? 'bun.exe' : 'bun'
  const candidates = [
    env.ROO_BUN_PATH?.trim(),
    join(dirname(execPath), 'third_party', bun),
    basename(execPath).startsWith('bun') ? execPath : undefined,
    join(home, '.bun', 'bin', bun),
    ...(platform === 'win32'
      ? []
      : ['/opt/homebrew/bin/bun', '/usr/local/bin/bun']),
  ]
  return candidates.find((path): path is string => !!path && exists(path))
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
  /** The JDK home (symlinks resolved), kept readable inside the confinement. */
  home: string
  java: string
  javac: string
}

export interface JdkProbe {
  isExecutable(path: string): boolean
  /** Entry names in a directory, or [] when it does not exist. */
  list(dir: string): string[]
  realpath(path: string): string
  /** Output of /usr/libexec/java_home, or undefined when it finds nothing. */
  javaHome(): string | undefined
}

const systemProbe: JdkProbe = {
  isExecutable,
  list: (dir) => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
  realpath: (path) => realpathSync(path),
  javaHome: () =>
    existsSync('/usr/libexec/java_home')
      ? run('/usr/libexec/java_home', [])
      : undefined,
}

/** Newest first: openjdk@27 before openjdk@21, temurin-25 before temurin-17. */
function byVersionDescending(a: string, b: string): number {
  return b.localeCompare(a, 'en', { numeric: true })
}

/**
 * The bin directories that may hold a JDK, in the order they are tried:
 * JAVA_HOME, /usr/libexec/java_home (JDKs in /Library/Java), Homebrew's
 * openjdk (keg-only, so not on PATH), versioned openjdk@N kegs, then JDKs
 * IntelliJ and similar tools download into ~/Library/Java.
 */
export function jdkBinCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: JdkProbe = systemProbe,
): string[] {
  const candidates: string[] = []
  const javaHomeEnv = env.JAVA_HOME?.trim()
  if (javaHomeEnv) candidates.push(join(javaHomeEnv, 'bin'))
  if (platform !== 'darwin') return candidates
  const libexecHome = probe.javaHome()
  if (libexecHome) candidates.push(join(libexecHome, 'bin'))
  candidates.push('/opt/homebrew/opt/openjdk/bin', '/usr/local/opt/openjdk/bin')
  for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
    const kegs = probe
      .list(prefix)
      .filter((name) => /^openjdk@\d+$/.test(name))
      .sort(byVersionDescending)
    candidates.push(...kegs.map((name) => join(prefix, name, 'bin')))
  }
  const userJvms = join(
    env.HOME || homedir(),
    'Library',
    'Java',
    'JavaVirtualMachines',
  )
  const jvms = probe.list(userJvms).sort(byVersionDescending)
  candidates.push(
    ...jvms.map((name) => join(userJvms, name, 'Contents', 'Home', 'bin')),
  )
  return candidates
}

/**
 * The first real JDK (java and javac both present) among jdkBinCandidates.
 * The /usr/bin launchers are never used: without a JDK they are stubs that
 * open an "install Java" dialog, so a JAVA_HOME of /usr is skipped too.
 */
export function findJdk(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: JdkProbe = systemProbe,
): JavaToolchain | undefined {
  for (const bin of jdkBinCandidates(env, platform, probe)) {
    const exe = platform === 'win32' ? '.exe' : ''
    const javac = join(bin, `javac${exe}`)
    const java = join(bin, `java${exe}`)
    if (!probe.isExecutable(javac) || !probe.isExecutable(java)) continue
    let realJavac: string
    let realJava: string
    try {
      realJavac = probe.realpath(javac)
      realJava = probe.realpath(java)
    } catch {
      continue
    }
    if (dirname(realJavac) === '/usr/bin' || dirname(realJava) === '/usr/bin') {
      continue
    }
    return {
      home: dirname(dirname(realJavac)),
      java: realJava,
      javac: realJavac,
    }
  }
  return undefined
}

/** Test seam: forget cached lookups. */
export function resetToolchainCache(): void {
  clangCache = undefined
}
