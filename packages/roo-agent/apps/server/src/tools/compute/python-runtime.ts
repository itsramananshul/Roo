/**
 * The managed Python runtime behind the compute tools.
 *
 * Nothing is assumed to be installed on the user's Mac. Roo bundles `uv`
 * (packaging/macos/build-macos.sh puts it next to the server binary), and on
 * macOS packaging includes CPython and its pinned scientific stack in the
 * signed app. On first use uv creates a writable virtual environment for
 * additional packages. Standalone builds provision their scientific stack
 * and managed interpreter in Roo's data directory:
 *
 *   <data dir>/python/
 *     cpython/            CPython builds uv manages (shared by every env)
 *     envs/<spec id>/     the venv; roo-runtime.json marks it complete
 *     mplconfig/          matplotlib's font cache, built once at setup
 *     tmp/                scratch for uv
 *
 * The spec id hashes the Python version and the lock below, so a Roo update
 * that changes either builds a fresh env and deletes the old one. Setup is
 * single-flight per server; a half-built env (no marker) is rebuilt.
 *
 * uv runs confined too: it may use the network but only write inside the
 * runtime directory and cannot read the user's home. Wheels only
 * (`--only-binary :all:`): installing never runs a package's build script,
 * which would otherwise execute downloaded code with network access.
 */

import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { getDataDir } from '../../lib/data-dir'
import {
  buildComputeProfile,
  confinedArgv,
  readDenyRoots,
  realDir,
  runLimited,
  sandboxConfinementSupported,
} from './confine'
import requirements from './python-requirements.txt' with { type: 'text' }

export const PYTHON_VERSION = '3.12.16'
const PYTHON_MINOR = PYTHON_VERSION.split('.').slice(0, 2).join('.')

/** What agents are told is preinstalled. */
export const PREINSTALLED_PACKAGES = [
  'numpy',
  'scipy',
  'sympy',
  'pandas',
  'matplotlib',
  'pint',
]

/**
 * The full resolved set for CPython 3.12, macOS arm64, with the sha256 of
 * each wheel that platform can use (PyPI's published digests). uv installs
 * with --require-hashes there, so a changed file on the index fails setup.
 * Other platforms install the same exact versions without hash checking.
 */
export const PYTHON_LOCK = requirements.trim().split('\n')

export const PYTHON_SPEC_ID = createHash('sha256')
  .update(`${PYTHON_VERSION}\n${PYTHON_LOCK.join('\n')}`)
  .digest('hex')
  .slice(0, 12)

const MARKER_FILE = 'roo-runtime.json'

/** Override for tests and development: reuse one prepared runtime. */
export const PYTHON_DIR_ENV = 'ROO_PYTHON_DIR'
/** Override for the uv binary (development builds have no bundled copy). */
export const UV_PATH_ENV = 'ROO_UV_PATH'

export function pythonRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[PYTHON_DIR_ENV]?.trim()
  return override || join(getDataDir(), 'python')
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The uv binary: ROO_UV_PATH, else the copy bundled next to the packaged
 * server (resources/bin/uv, uv.exe on Windows), else one the user installed.
 */
export function resolveUv(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = isExecutable,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const home = env.HOME || homedir()
  const uv = platform === 'win32' ? 'uv.exe' : 'uv'
  const candidates = [
    env[UV_PATH_ENV]?.trim(),
    join(dirname(execPath), uv),
    ...(platform === 'win32'
      ? []
      : ['/opt/homebrew/bin/uv', '/usr/local/bin/uv']),
    join(home, '.local', 'bin', uv),
    join(home, '.cargo', 'bin', uv),
  ]
  return candidates.find((path): path is string => !!path && exists(path))
}

export interface PythonRuntime {
  runtimeDir: string
  envDir: string
  python: string
  /** The signed base interpreter lives outside the writable runtime. */
  bundledPythonDir?: string
  /** Prebuilt matplotlib cache, copied into each workspace. */
  mplConfigDir: string
  /** Set when this call performed the first-use setup. */
  setupNote?: string
}

/** Thrown when the runtime cannot be set up; the message is user-facing. */
export class PythonRuntimeError extends Error {}

/** The interpreter inside a virtual environment: Scripts\python.exe on Windows. */
export function venvPython(
  envDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? join(envDir, 'Scripts', 'python.exe')
    : join(envDir, 'bin', 'python')
}

function envPaths(runtimeDir: string) {
  const envDir = join(runtimeDir, 'envs', PYTHON_SPEC_ID)
  return {
    envDir,
    python: venvPython(envDir),
    marker: join(envDir, MARKER_FILE),
    mplConfigDir: join(runtimeDir, 'mplconfig'),
    cpythonDir: join(runtimeDir, 'cpython'),
    cacheDir: join(runtimeDir, 'cache'),
    tmpDir: join(runtimeDir, 'tmp'),
  }
}

function bundledPythonDir(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  const dir = join(dirname(process.execPath), '..', 'cpython')
  return isExecutable(join(dir, 'bin', `python${PYTHON_MINOR}`))
    ? realDir(dir)
    : undefined
}

export function pythonReadableDirs(runtime: PythonRuntime): string[] {
  const dirs = [realDir(runtime.runtimeDir)]
  if (runtime.bundledPythonDir) dirs.push(runtime.bundledPythonDir)
  return dirs
}

async function markerOk(
  marker: string,
  bundledDir: string | undefined,
): Promise<boolean> {
  try {
    const data = JSON.parse(await readFile(marker, 'utf-8')) as {
      spec?: string
      bundledPythonDir?: string
    }
    return data.spec === PYTHON_SPEC_ID && data.bundledPythonDir === bundledDir
  } catch {
    return false
  }
}

function uvEnv(runtimeDir: string): Record<string, string> {
  const paths = envPaths(runtimeDir)
  return {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME || homedir(),
    LANG: 'en_US.UTF-8',
    TMPDIR: paths.tmpDir,
    UV_NO_CONFIG: '1',
    UV_NO_PROGRESS: '1',
    UV_CACHE_DIR: paths.cacheDir,
    UV_PYTHON_INSTALL_DIR: paths.cpythonDir,
    UV_PYTHON_PREFERENCE: 'only-managed',
    UV_PYTHON_DOWNLOADS: 'automatic',
    // Never install python3.12 shims into ~/.local/bin.
    UV_PYTHON_INSTALL_BIN: '0',
  }
}

/**
 * uv's profile: network allowed (it downloads), writes only to the runtime
 * directory, reads under the home directory limited to the runtime and uv.
 */
function uvProfile(
  runtimeDir: string,
  uv: string,
  bundledDir: string | undefined,
): string | undefined {
  if (!sandboxConfinementSupported()) return undefined
  return buildComputeProfile({
    writable: [realDir(runtimeDir)],
    readable: [realDir(dirname(uv)), ...(bundledDir ? [bundledDir] : [])],
    denyReadUnder: readDenyRoots(false),
    network: true,
  })
}

async function runUv(
  uv: string,
  runtimeDir: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const bundledDir = bundledPythonDir()
  const result = await runLimited({
    argv: confinedArgv([uv, ...args], uvProfile(runtimeDir, uv, bundledDir)),
    cwd: runtimeDir,
    env: {
      ...uvEnv(runtimeDir),
      ...(bundledDir ? { UV_PYTHON_DOWNLOADS: 'never' } : {}),
    },
    signal,
    maxOutputBytes: 256 * 1024,
    timeLimitMs: 180_000,
  })
  if (result.aborted) throw new PythonRuntimeError('Stopped by the user.')
  if (result.timedOut) {
    throw new PythonRuntimeError(`uv ${args[0]} took too long to finish.`)
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n')
    throw new PythonRuntimeError(
      `uv ${args[0]} ${args[1] ?? ''} failed (exit ${result.exitCode ?? result.signal}):\n${detail.slice(-15).join('\n')}`,
    )
  }
  return `${result.stdout}\n${result.stderr}`
}

/** The lock as a requirements file: hashes only where they match the platform. */
export function lockRequirements(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { text: string; hashed: boolean } {
  const hashed = platform === 'darwin' && arch === 'arm64'
  const lines = hashed
    ? PYTHON_LOCK
    : PYTHON_LOCK.map((line) => line.split(' ')[0])
  return { text: `${lines.join('\n')}\n`, hashed }
}

async function buildRuntime(
  runtimeDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const uv = resolveUv()
  if (!uv) {
    throw new PythonRuntimeError(
      'Python is unavailable: this Roo build has no bundled uv (the runtime installer) and none is installed. Set ROO_UV_PATH to a uv binary or install uv.',
    )
  }
  const started = performance.now()
  const paths = envPaths(runtimeDir)
  const bundledDir = bundledPythonDir()
  if (
    !bundledDir &&
    process.platform === 'darwin' &&
    process.execPath.includes('.app/Contents/Resources/')
  ) {
    throw new PythonRuntimeError(
      'Python is unavailable: the signed Roo app is missing its CPython runtime. Reinstall Roo from a complete Mac package.',
    )
  }
  const basePython = bundledDir
    ? join(bundledDir, 'bin', `python${PYTHON_MINOR}`)
    : PYTHON_VERSION
  await mkdir(paths.tmpDir, { recursive: true, mode: 0o700 })
  await rm(paths.envDir, { recursive: true, force: true })
  try {
    if (!bundledDir) {
      await runUv(
        uv,
        runtimeDir,
        ['python', 'install', PYTHON_VERSION, '--no-bin'],
        signal,
      )
    }
    await runUv(
      uv,
      runtimeDir,
      [
        'venv',
        '--relocatable',
        '--python',
        basePython,
        ...(bundledDir ? ['--system-site-packages'] : []),
        paths.envDir,
      ],
      signal,
    )
    if (!bundledDir) {
      const lock = lockRequirements()
      const requirements = join(
        paths.tmpDir,
        `requirements-${PYTHON_SPEC_ID}.txt`,
      )
      await writeFile(requirements, lock.text, 'utf-8')
      await runUv(
        uv,
        runtimeDir,
        [
          'pip',
          'install',
          '--python',
          paths.python,
          '--only-binary',
          ':all:',
          '--compile-bytecode',
          ...(lock.hashed ? ['--require-hashes'] : []),
          '-r',
          requirements,
        ],
        signal,
      )
    }
    await buildFontCache(runtimeDir, paths.python, bundledDir, signal)
    await writeFile(
      paths.marker,
      JSON.stringify({
        spec: PYTHON_SPEC_ID,
        python: PYTHON_VERSION,
        bundledPythonDir: bundledDir,
        createdAt: new Date().toISOString(),
      }),
      'utf-8',
    )
  } catch (error) {
    await rm(paths.envDir, { recursive: true, force: true })
    throw error
  } finally {
    // uv clones files out of its cache on APFS, so the env does not need it.
    await rm(paths.cacheDir, { recursive: true, force: true })
  }
  await removeStaleEnvs(runtimeDir)
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  const source = bundledDir ? 'configured bundled' : 'installed'
  return `Set up Python (first use): ${source} CPython ${PYTHON_VERSION} with ${PREINSTALLED_PACKAGES.join(', ')} in ${seconds}s; later calls reuse it.`
}

/**
 * matplotlib scans the system fonts the first time it is imported (several
 * seconds). Doing it once here, with the same read limits kernels get, lets
 * every workspace start from a copy of the cache.
 */
async function buildFontCache(
  runtimeDir: string,
  python: string,
  bundledDir: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const paths = envPaths(runtimeDir)
  await mkdir(paths.mplConfigDir, { recursive: true })
  const profile = sandboxConfinementSupported()
    ? buildComputeProfile({
        writable: [realDir(runtimeDir)],
        readable: bundledDir ? [bundledDir] : [],
        denyReadUnder: readDenyRoots(false),
      })
    : undefined
  const result = await runLimited({
    argv: confinedArgv(
      [python, '-I', '-c', 'import matplotlib.font_manager'],
      profile,
    ),
    cwd: runtimeDir,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: process.env.HOME || homedir(),
      TMPDIR: paths.tmpDir,
      MPLCONFIGDIR: paths.mplConfigDir,
      MPLBACKEND: 'Agg',
    },
    signal,
    timeLimitMs: 30_000,
  })
  if (result.timedOut) {
    throw new PythonRuntimeError('Python timed out while checking matplotlib.')
  }
  if (result.exitCode !== 0) {
    throw new PythonRuntimeError(
      `The new Python environment failed its import check:\n${result.stderr.trim().split('\n').slice(-10).join('\n')}`,
    )
  }
}

async function removeStaleEnvs(runtimeDir: string): Promise<void> {
  const envsDir = join(runtimeDir, 'envs')
  const entries = await readdir(envsDir).catch(() => [] as string[])
  await Promise.all(
    entries
      .filter((name) => name !== PYTHON_SPEC_ID)
      .map((name) => rm(join(envsDir, name), { recursive: true, force: true })),
  )
}

/**
 * The first-use setup all callers share. It runs on its own abort signal:
 * one caller's Stop only ends that caller's wait, and the setup is stopped
 * only when every caller waiting for it has gone.
 */
interface SharedSetup {
  promise: Promise<string>
  stop: AbortController
  waiters: number
}

/**
 * Per runtime directory: the setup in progress, and the latest setup (settled
 * or not), so a new one starts only after the last one in that directory has
 * cleaned up. Another directory's setup never blocks or absorbs this one.
 */
const sharedByDir = new Map<string, SharedSetup>()
const lastSetupByDir = new Map<string, Promise<unknown>>()

function startSetup(runtimeDir: string): SharedSetup {
  const stop = new AbortController()
  const prior = lastSetupByDir.get(runtimeDir) ?? Promise.resolve()
  const setup: SharedSetup = {
    stop,
    waiters: 0,
    promise: (async () => {
      // A stopped setup removes its half-built env as it unwinds.
      await prior.catch(() => {})
      stop.signal.throwIfAborted()
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
      return buildRuntime(runtimeDir, stop.signal)
    })(),
  }
  const settled = setup.promise.catch(() => {})
  settled.finally(() => {
    if (sharedByDir.get(runtimeDir) === setup) sharedByDir.delete(runtimeDir)
    if (lastSetupByDir.get(runtimeDir) === settled)
      lastSetupByDir.delete(runtimeDir)
  })
  lastSetupByDir.set(runtimeDir, settled)
  return setup
}

/** `promise`, unless `signal` stops this caller's wait first. */
function waitUnlessStopped<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new PythonRuntimeError('Stopped by the user.'))
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Returns the ready runtime, setting it up on first use. Concurrent callers
 * share one setup; each caller's `signal` stops only its own wait, and the
 * setup itself stops when no caller is left. An aborted or failed setup
 * leaves nothing half-installed.
 */
export async function ensurePythonRuntime(
  signal?: AbortSignal,
): Promise<PythonRuntime> {
  const runtimeDir = pythonRuntimeDir()
  const paths = envPaths(runtimeDir)
  const bundledDir = bundledPythonDir()
  const ready = () => ({
    runtimeDir,
    envDir: paths.envDir,
    python: paths.python,
    bundledPythonDir: bundledDir,
    mplConfigDir: paths.mplConfigDir,
  })
  if (existsSync(paths.python) && (await markerOk(paths.marker, bundledDir))) {
    return ready()
  }
  if (signal?.aborted) throw new PythonRuntimeError('Stopped by the user.')
  let setup = sharedByDir.get(runtimeDir)
  if (!setup) {
    setup = startSetup(runtimeDir)
    sharedByDir.set(runtimeDir, setup)
  }
  setup.waiters++
  try {
    const setupNote = await waitUnlessStopped(setup.promise, signal)
    return { ...ready(), setupNote }
  } catch (error) {
    if (setup.stop.signal.aborted) {
      throw new PythonRuntimeError('Stopped by the user.')
    }
    throw error
  } finally {
    setup.waiters--
    if (setup.waiters === 0 && signal?.aborted) {
      // Nobody is waiting any more: stop the download, and let the next
      // caller start a fresh setup once this one has cleaned up.
      setup.stop.abort()
      if (sharedByDir.get(runtimeDir) === setup) sharedByDir.delete(runtimeDir)
    }
  }
}

/** Test hook: whether a first-use setup is in progress. */
export function pythonSetupInProgress(): boolean {
  return sharedByDir.has(pythonRuntimeDir())
}

/** Whether the runtime is already set up (no download needed). */
export async function pythonRuntimeReady(): Promise<boolean> {
  const paths = envPaths(pythonRuntimeDir())
  return (
    existsSync(paths.python) &&
    (await markerOk(paths.marker, bundledPythonDir()))
  )
}

/**
 * A requirement the agent may install: a PyPI name with optional extras and
 * one version clause. No URLs, paths or options, so nothing can redirect uv
 * to another index or a local file.
 */
const REQUIREMENT_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})(?:\[[A-Za-z0-9._,-]{1,100}\])?(?:(?:==|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+!_-]{1,50})?$/

export function validRequirement(spec: string): boolean {
  return REQUIREMENT_RE.test(spec)
}

/**
 * Installs extra packages into the managed env, from wheels only and
 * constrained to the locked versions so a new package can never swap out
 * numpy or sympy under the other tools. Packages are shared by every
 * conversation and kept until a Roo update changes the base environment.
 */
export async function installPythonPackages(
  specs: string[],
  signal?: AbortSignal,
): Promise<string> {
  const bad = specs.filter((spec) => !validRequirement(spec))
  if (bad.length > 0) {
    throw new PythonRuntimeError(
      `Not a plain package requirement: ${bad.join(', ')}. Use names like "networkx" or "networkx==3.4".`,
    )
  }
  const runtime = await ensurePythonRuntime(signal)
  const uv = resolveUv()
  if (!uv) throw new PythonRuntimeError('uv is unavailable.')
  const paths = envPaths(runtime.runtimeDir)
  await mkdir(paths.tmpDir, { recursive: true, mode: 0o700 })
  const constraints = join(paths.tmpDir, `constraints-${PYTHON_SPEC_ID}.txt`)
  await writeFile(constraints, lockRequirements('linux').text, 'utf-8')
  try {
    const output = await runUv(
      uv,
      runtime.runtimeDir,
      [
        'pip',
        'install',
        '--python',
        runtime.python,
        '--only-binary',
        ':all:',
        '--compile-bytecode',
        '-c',
        constraints,
        ...specs,
      ],
      signal,
    )
    const installed = output
      .split('\n')
      .filter((line) => /^\s*[+-] /.test(line))
      .map((line) => line.trim())
    const note = runtime.setupNote ? `${runtime.setupNote}\n` : ''
    return `${note}${
      installed.length > 0
        ? `Installed:\n${installed.join('\n')}`
        : `Already installed: ${specs.join(', ')}`
    }`
  } finally {
    await rm(paths.cacheDir, { recursive: true, force: true })
  }
}

/**
 * Gives a workspace its own matplotlib config dir seeded with the runtime's
 * font cache (kernels cannot write the shared one).
 */
export async function seedWorkspaceCaches(
  workspace: string,
  runtime: PythonRuntime,
): Promise<string> {
  const target = join(workspace, '.cache', 'matplotlib')
  await mkdir(target, { recursive: true })
  await mkdir(join(workspace, '.tmp'), { recursive: true })
  const files = await readdir(runtime.mplConfigDir).catch(() => [] as string[])
  for (const name of files.filter((file) => file.startsWith('fontlist'))) {
    const dest = join(target, name)
    const exists = await stat(dest).then(
      () => true,
      () => false,
    )
    if (!exists) await cp(join(runtime.mplConfigDir, name), dest)
  }
  return target
}
