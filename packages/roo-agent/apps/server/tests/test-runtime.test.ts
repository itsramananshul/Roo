/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import {
  createTestRuntimePlan,
  type TestRuntimePlan,
} from './__helpers__/test-runtime'
import { ALLOW_INSTALLED_BROWSER_ENV } from './__helpers__/test-safety'

const originalEnv = {
  ROO_BINARY: process.env.ROO_BINARY,
  BROWSEROS_BINARY: process.env.BROWSEROS_BINARY,
  ROO_TEST_HEADLESS: process.env.ROO_TEST_HEADLESS,
  ROO_TEST_CDP_PORT: process.env.ROO_TEST_CDP_PORT,
  [ALLOW_INSTALLED_BROWSER_ENV]: process.env[ALLOW_INSTALLED_BROWSER_ENV],
}
const SAFE_BINARY = '/opt/roo-test-browser/Roo Navigator'
const runtimePlans: TestRuntimePlan[] = []

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

beforeEach(() => {
  process.env.ROO_BINARY = SAFE_BINARY
  delete process.env.BROWSEROS_BINARY
  delete process.env[ALLOW_INSTALLED_BROWSER_ENV]
  delete process.env.ROO_TEST_HEADLESS
})

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    setEnv(key, value)
  }
  for (const plan of runtimePlans) {
    rmSync(plan.userDataDir, { recursive: true, force: true })
  }
  runtimePlans.length = 0
})

async function resolveHeadless(value: string | undefined): Promise<boolean> {
  setEnv('ROO_TEST_HEADLESS', value)
  const plan = await createTestRuntimePlan()
  runtimePlans.push(plan)
  return plan.headless
}

describe('createTestRuntimePlan headless mode', () => {
  it('defaults to headless when the flag is absent', async () => {
    expect(await resolveHeadless(undefined)).toBe(true)
  })

  it('uses headless mode when the flag is true', async () => {
    expect(await resolveHeadless('true')).toBe(true)
  })

  it('uses headed mode when the flag is false', async () => {
    expect(await resolveHeadless('false')).toBe(false)
  })
})

describe('createTestRuntimePlan browser safety', () => {
  it('uses ROO_BINARY, never the installed Roo fallback', async () => {
    const plan = await createTestRuntimePlan()
    runtimePlans.push(plan)
    expect(plan.binaryPath).toBe(SAFE_BINARY)
  })

  it('fails before starting anything when ROO_BINARY is not set', async () => {
    delete process.env.ROO_BINARY
    await expect(createTestRuntimePlan()).rejects.toThrow(
      'ROO_BINARY is not set',
    )
  })

  it.each([
    '/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/Roo Navigator',
    'C:\\Program Files\\Roo\\Roo.exe',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Roo\\Roo.exe',
    '%LOCALAPPDATA%\\Programs\\Roo\\Roo.exe',
  ])('refuses the installed Roo binary at %s', async (installedPath) => {
    process.env.ROO_BINARY = installedPath
    await expect(createTestRuntimePlan()).rejects.toThrow(
      'Refusing to run browser-backed tests',
    )
  })

  it('allows an installed path only with the explicit override', async () => {
    process.env.ROO_BINARY = '/Applications/Roo.app/Roo'
    process.env[ALLOW_INSTALLED_BROWSER_ENV] = '1'
    const plan = await createTestRuntimePlan()
    runtimePlans.push(plan)
    expect(plan.binaryPath).toBe('/Applications/Roo.app/Roo')
  })

  it('refuses the installed Roo ports in test overrides', async () => {
    process.env.ROO_TEST_CDP_PORT = '9311'
    await expect(createTestRuntimePlan()).rejects.toThrow(
      'default port of the installed Roo',
    )
    process.env.ROO_TEST_CDP_PORT = '9216'
    await expect(createTestRuntimePlan()).rejects.toThrow(
      'default port of the installed Roo',
    )
  })
})
