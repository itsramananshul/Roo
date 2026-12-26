/**
 * The managed Python runtime behind the compute tools.
 *
 * Nothing is assumed to be installed on the user's Mac. Roo bundles `uv`
 * (packaging/macos/build-macos.sh puts it next to the server binary), and on
 * first use uv downloads a standalone CPython and a pinned scientific stack
 * into Roo's data directory:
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
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { getDataDir } from '../../lib/data-dir'
import {
  makeFolderWithoutLinks,
  writeWithoutLinks,
} from '../filesystem/no-links'
import {
  OutsideWorkspaceError,
  resolveWorkspaceWritePathFromRoot,
} from '../filesystem/path-boundary'
import {
  buildComputeProfile,
  confinedArgv,
  readDenyRoots,
  realDir,
  runLimited,
  sandboxConfinementSupported,
} from './confine'

export const PYTHON_VERSION = '3.12.16'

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
export const PYTHON_LOCK = [
  'contourpy==1.4.0 --hash=sha256:c76f3a5318164db7d9401132fc1b5364b784c613c93fa506e3b5e6d1bf353ec8',
  'cycler==0.12.1 --hash=sha256:85cef7cff222d8644161529808465972e51340599459b8ac3ccbac5a854e0d30',
  'flexcache==0.3 --hash=sha256:d43c9fea82336af6e0115e308d9d33a185390b8346a017564611f1466dcd2e32',
  'flexparser==0.4 --hash=sha256:3738b456192dcb3e15620f324c447721023c0293f6af9955b481e91d00179846',
  'fonttools==4.69.1 --hash=sha256:42d8b7c35023553e4adeaab89266fbcf47871675bea53111c93c030e733c3160 --hash=sha256:20e9dfac71694d9eeae48bb53c877bdf43b914794d69a769940728a1929cc835',
  'kiwisolver==1.5.1 --hash=sha256:63fb7294b768f444eb4b068965f2662f28c2fd4161e23bd60fcf3ff27b74c046 --hash=sha256:1798e83840c3f627246104c4d8a9639c60fa068adf9ce92b61791781fa8a68c1',
  'matplotlib==3.11.2 --hash=sha256:ef31985c4dedb5f1424e1aec6849a47dd37689cb7fa3c20b1b82187f26806261',
  'mpmath==1.3.0 --hash=sha256:a0b2b9fe80bbcd81a6647ff13108738cfb482d481d826cc0e02f5b35e5c88d2c',
  'numpy==2.5.5 --hash=sha256:b96e9ee49ccbdb5676359f852a4497f7a9c5df6c377d8877f5330d6fd3ff42e4 --hash=sha256:a3856a97e48ed8371c680fb04120b99fbcc29f2076ebe6dc3deb34f77947c5ca',
  'packaging==26.4 --hash=sha256:81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2',
  'pandas==3.1.2 --hash=sha256:88f565b046befa51b6729a4c1e919302209cf4026ef0414264f01514842b0984',
  'pillow==13.0.0 --hash=sha256:fc481f742ccda20e9ed760b8f978dff50f2a4e9bc253ac167fb0a05b0783ef52',
  'pint==0.26.2 --hash=sha256:c94124cdb19baa1a84bb65c8bb9a620a9636b9b9cd80f32f30ad7ff795ea2eb8',
  'platformdirs==4.14.10 --hash=sha256:07e98f10d92bf06a67da3ed7c0ddaf972b44d2325294e42e63bf7ac56eb98207',
  'pyparsing==3.3.3 --hash=sha256:ece8c00a69cf01b45d0b1dedabb469c90d8caf996d4fda40f147627a122849a4',
  'python-dateutil==4.0.0 --hash=sha256:a5e246f79eb80475e691bf93862cead98decd8a498cf53ba0516fcdc0f50dc1c',
  'scipy==1.18.1 --hash=sha256:e708533e8b2ae2497d65346538a7dcc92814410b25b81432eac66de0f2af8265 --hash=sha256:7bbf207c4453ce1ad2e00b17313852b33310b83090c2311bdaf97f93c0380d12',
  'sympy==1.14.0 --hash=sha256:e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5',
  'typing-extensions==4.16.0 --hash=sha256:481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8',
  'tzdata==2026.6 --hash=sha256:0a10eec6e13ef16b627fabed9a5f2ba61a62b1c67f327305f4e7e412a70b4aec',
]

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

/**
 * The interpreter to start when the process itself is measured. On Windows the
 * venv's python.exe only starts the real interpreter as a child, so a memory
 * limit on it never applied; this starts the real one (named in pyvenv.cfg)
 * with the variable that launcher uses to say which environment it is for.
 */
export async function directPython(
  runtime: Pick<PythonRuntime, 'envDir' | 'python'>,
  platform: NodeJS.Platform = process.platform,
): Promise<{ command: string; env: Record<string, string> }> {
  if (platform === 'win32') {
    const config = await readFile(
      join(runtime.envDir, 'pyvenv.cfg'),
      'utf-8',
    ).catch(() => '')
    const home = /^home\s*=\s*(.+?)\s*$/m.exec(config)?.[1]
    if (home) {
      return {
        command: win32.join(home, 'python.exe'),
        env: { __PYVENV_LAUNCHER__: runtime.python },
      }
    }
  }
  return { command: runtime.python, env: {} }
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

async function markerOk(marker: string): Promise<boolean> {
  try {
    const data = JSON.parse(await readFile(marker, 'utf-8')) as {
      spec?: string
    }
    return data.spec === PYTHON_SPEC_ID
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
function uvProfile(runtimeDir: string, uv: string): string | undefined {
  if (!sandboxConfinementSupported()) return undefined
  return buildComputeProfile({
    writable: [realDir(runtimeDir)],
    readable: [realDir(dirname(uv))],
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
  const result = await runLimited({
    argv: confinedArgv([uv, ...args], uvProfile(runtimeDir, uv)),
    cwd: runtimeDir,
    env: uvEnv(runtimeDir),
    signal,
    maxOutputBytes: 256 * 1024,
  })
  if (result.aborted) throw new PythonRuntimeError('Stopped by the user.')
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
  await mkdir(paths.tmpDir, { recursive: true, mode: 0o700 })
  await rm(paths.envDir, { recursive: true, force: true })
  try {
    await runUv(
      uv,
      runtimeDir,
      ['python', 'install', PYTHON_VERSION, '--no-bin'],
      signal,
    )
    await runUv(
      uv,
      runtimeDir,
      ['venv', '--relocatable', '--python', PYTHON_VERSION, paths.envDir],
      signal,
    )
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
    await buildFontCache(runtimeDir, paths.python, signal)
    await writeFile(
      paths.marker,
      JSON.stringify({
        spec: PYTHON_SPEC_ID,
        python: PYTHON_VERSION,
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
  return `Set up Python (first use): installed CPython ${PYTHON_VERSION} with ${PREINSTALLED_PACKAGES.join(', ')} in ${seconds}s; later calls reuse it.`
}

/**
 * matplotlib scans the system fonts the first time it is imported (several
 * seconds). Doing it once here, with the same read limits kernels get, lets
 * every workspace start from a copy of the cache.
 */
async function buildFontCache(
  runtimeDir: string,
  python: string,
  signal?: AbortSignal,
): Promise<void> {
  const paths = envPaths(runtimeDir)
  await mkdir(paths.mplConfigDir, { recursive: true })
  const profile = sandboxConfinementSupported()
    ? buildComputeProfile({
        writable: [realDir(runtimeDir)],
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
  })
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
  const ready = () => ({
    runtimeDir,
    envDir: paths.envDir,
    python: paths.python,
    mplConfigDir: paths.mplConfigDir,
  })
  if (existsSync(paths.python) && (await markerOk(paths.marker))) {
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
  return existsSync(paths.python) && (await markerOk(paths.marker))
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

/** The workspaces being seeded right now. */
const seeding = new Map<string, Promise<string>>()

/**
 * Gives a workspace its own matplotlib config dir seeded with the runtime's
 * font cache (kernels cannot write the shared one). Calls that arrive together
 * share one copy: two at once would write the same file and fail.
 */
export function seedWorkspaceCaches(
  workspace: string,
  runtime: PythonRuntime,
): Promise<string> {
  const running = seeding.get(workspace)
  if (running) return running
  const seed = copyWorkspaceCaches(workspace, runtime).finally(() => {
    seeding.delete(workspace)
  })
  seeding.set(workspace, seed)
  return seed
}

async function copyWorkspaceCaches(
  workspace: string,
  runtime: PythonRuntime,
): Promise<string> {
  await makeWorkspaceFolder(workspace, '.tmp')
  const config = join('.cache', 'matplotlib')
  const target = await makeWorkspaceFolder(workspace, config)
  if (!target) return join(workspace, config)
  const files = await readdir(runtime.mplConfigDir).catch(() => [] as string[])
  for (const name of files.filter((file) => file.startsWith('fontlist'))) {
    const dest = join(target, name)
    const exists = await lstat(dest).then(
      () => true,
      () => false,
    )
    if (!exists) {
      const cache = await readFile(join(runtime.mplConfigDir, name))
      await writeWithoutLinks(dest, cache)
    }
  }
  return target
}

/**
 * Creates a folder in the workspace and returns its real path, or null when
 * code there made it a link to somewhere else. Python cannot write to such a
 * folder either, but it runs without one.
 */
async function makeWorkspaceFolder(
  workspace: string,
  path: string,
): Promise<string | null> {
  try {
    const folder = await resolveWorkspaceWritePathFromRoot(workspace, path)
    await makeFolderWithoutLinks(folder)
    return folder
  } catch (error) {
    if (error instanceof OutsideWorkspaceError) return null
    throw error
  }
}
