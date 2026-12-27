import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEST_PORTS } from '@roo/shared/constants/ports'
import { readEnv } from '@roo/shared/env/roo-env'
import {
  assertSafeTestPort,
  INSTALLED_ROO_PORTS,
  requireTestBrowserBinary,
} from './test-safety'

const PORT_SCAN_RANGE = 100

export interface RuntimePorts {
  cdp: number
  server: number
  extension: number
}

export interface TestRuntimePlan {
  ports: RuntimePorts
  userDataDir: string
  binaryPath: string
  headless: boolean
  extraArgs: string[]
  usesFixedPorts: boolean
}

function parseExtraArgs(value: string | undefined): string[] {
  if (!value) {
    return []
  }
  return value
    .split(/\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function parsePort(
  value: string | undefined,
  envName: string,
): number | undefined {
  if (!value) {
    return undefined
  }

  const parsed = Number.parseInt(value, 10)
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid ${envName} value: ${value}`)
  }
  return parsed
}

async function isPortAvailable(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen(port, () => {
      server.close(() => resolve(true))
    })
  })
}

async function findAvailablePort(
  startPort: number,
  reserved: Set<number>,
): Promise<number> {
  for (let port = startPort; port < startPort + PORT_SCAN_RANGE; port++) {
    if (reserved.has(port) || INSTALLED_ROO_PORTS.has(port)) {
      continue
    }
    if (await isPortAvailable(port)) {
      reserved.add(port)
      return port
    }
  }
  throw new Error(`Failed to find available port near ${startPort}`)
}

function resolveFixedPort(
  testEnvName:
    | 'ROO_TEST_CDP_PORT'
    | 'ROO_TEST_SERVER_PORT'
    | 'ROO_TEST_EXTENSION_PORT',
  baseEnvName: 'ROO_CDP_PORT' | 'ROO_SERVER_PORT' | 'ROO_EXTENSION_PORT',
): number | undefined {
  const testPort = parsePort(process.env[testEnvName], testEnvName)
  if (testPort !== undefined) {
    assertSafeTestPort(testPort, testEnvName)
    return testPort
  }
  if (readEnv('ROO_TEST_USE_ENV_PORTS') === 'true') {
    const basePort = parsePort(process.env[baseEnvName], baseEnvName)
    if (basePort !== undefined) assertSafeTestPort(basePort, baseEnvName)
    return basePort
  }
  return undefined
}

function assertUniquePorts(ports: RuntimePorts): void {
  assertSafeTestPort(ports.cdp, 'CDP port')
  assertSafeTestPort(ports.server, 'server port')
  assertSafeTestPort(ports.extension, 'extension port')
  const values = new Set([ports.cdp, ports.server, ports.extension])
  if (values.size !== 3) {
    throw new Error(
      `Port conflict detected: cdp=${ports.cdp} server=${ports.server} extension=${ports.extension}`,
    )
  }
}

export async function resolveRuntimePorts(): Promise<{
  ports: RuntimePorts
  usesFixedPorts: boolean
}> {
  const cdpOverride = resolveFixedPort('ROO_TEST_CDP_PORT', 'ROO_CDP_PORT')
  const serverOverride = resolveFixedPort(
    'ROO_TEST_SERVER_PORT',
    'ROO_SERVER_PORT',
  )
  const extensionOverride = resolveFixedPort(
    'ROO_TEST_EXTENSION_PORT',
    'ROO_EXTENSION_PORT',
  )

  const reserved = new Set<number>()
  const cdp = cdpOverride ?? (await findAvailablePort(TEST_PORTS.cdp, reserved))
  reserved.add(cdp)
  const server =
    serverOverride ?? (await findAvailablePort(TEST_PORTS.server, reserved))
  reserved.add(server)
  const extension =
    extensionOverride ??
    (await findAvailablePort(TEST_PORTS.extension, reserved))

  const ports = { cdp, server, extension }
  assertUniquePorts(ports)

  return {
    ports,
    usesFixedPorts:
      cdpOverride !== undefined ||
      serverOverride !== undefined ||
      extensionOverride !== undefined,
  }
}

/** Resolves test environment settings into an explicit browser launch plan. */
export async function createTestRuntimePlan(): Promise<TestRuntimePlan> {
  const binaryPath = requireTestBrowserBinary()
  const resolvedPorts = await resolveRuntimePorts()
  const userDataDir = mkdtempSync(join(tmpdir(), 'roo-test-'))
  const headless = readEnv('ROO_TEST_HEADLESS') !== 'false'
  const extraArgs = parseExtraArgs(readEnv('ROO_TEST_EXTRA_ARGS'))

  return {
    ports: resolvedPorts.ports,
    userDataDir,
    binaryPath,
    headless,
    extraArgs,
    usesFixedPorts: resolvedPorts.usesFixedPorts,
  }
}
