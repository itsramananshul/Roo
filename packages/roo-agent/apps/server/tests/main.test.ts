/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'

const config = {
  cdpPort: 9222,
  serverPort: 9100,
  agentPort: 9100,
  extensionPort: null,
  resourcesDir: '/tmp/roo-resources',
  executionDir: '/tmp/roo-execution',
  mcpAllowRemote: false,
  aiSdkDevtoolsEnabled: false,
  instanceClientId: 'client-test',
  instanceInstallId: 'config-install-test',
}

describe('Application.start', () => {
  afterEach(() => {
    mock.restore()
    mock.clearAllMocks()
  })

  it('starts with the CDP backend only', async () => {
    const {
      Application,
      browserModule,
      cdpConnect,
      createHttpServer,
      loggerError,
      loggerInfo,
      loggerWarn,
    } = await setupApplicationTest()
    const app = new Application(config)

    await app.start()

    expect(cdpConnect).toHaveBeenCalledTimes(1)
    expect(createHttpServer).toHaveBeenCalledTimes(1)
    expect(createHttpServer.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        browser: expect.any(browserModule.Browser),
      }),
    )
    expect(createHttpServer.mock.calls[0]?.[0]).not.toHaveProperty('controller')
    expect(loggerInfo).toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('stores the database below the Roo directory instead of the execution directory', async () => {
    const originalRooDir = process.env.ROO_DIR
    process.env.ROO_DIR = '/tmp/roo-test-state'

    try {
      const { Application, initializeDb } = await setupApplicationTest()
      const app = new Application(config)

      await app.start()

      expect(initializeDb).toHaveBeenCalledWith({
        dbPath: '/tmp/roo-test-state/db/roo.sqlite',
        resourcesDir: config.resourcesDir,
        usedBefore: false,
      })
    } finally {
      if (originalRooDir === undefined) {
        delete process.env.ROO_DIR
      } else {
        process.env.ROO_DIR = originalRooDir
      }
    }
  })

  it('forgets pages of never-remember sites before it answers requests', async () => {
    const { Application, createHttpServer, forgetExcludedPages, loggerWarn } =
      await setupApplicationTest()
    const order: string[] = []
    forgetExcludedPages.mockImplementation(async () => {
      order.push('forget')
      throw new Error('database is locked')
    })
    createHttpServer.mockImplementation(async () => {
      order.push('listen')
      return {} as never
    })

    await new Application(config).start()

    // A failed cleanup is reported and does not stop Roo from starting.
    expect(order).toEqual(['forget', 'listen'])
    expect(loggerWarn).toHaveBeenCalledTimes(1)
  })

  it('does not wait for the removal of leftover temporary copies', async () => {
    const { Application, createHttpServer, removePrivateFileLeftovers } =
      await setupApplicationTest()
    removePrivateFileLeftovers.mockImplementation(() => new Promise(() => {}))

    await new Application(config).start()

    expect(removePrivateFileLeftovers).toHaveBeenCalledTimes(1)
    expect(createHttpServer).toHaveBeenCalledTimes(1)
  })

  it('uses installation.json identity instead of sidecar config identity', async () => {
    const { Application, identityInitialize, installationId } =
      await setupApplicationTest()
    const app = new Application(config)

    await app.start()

    expect(identityInitialize).toHaveBeenCalledWith({
      installId: installationId,
    })
  })
})

async function setupApplicationTest() {
  const apiServer = await import('../src/api/server')
  const browserModule = await import('@roo/browser-core/browser')
  const cdpModule = await import('@roo/browser-core/backends/cdp')
  const rooDir = await import('../src/lib/data-dir')
  const browsingStore = await import(
    '../src/lib/browsing-memory/browsing-store'
  )
  const dbModule = await import('../src/lib/db')
  const identityModule = await import('../src/lib/identity')
  const installationIdModule = await import('../src/lib/installation-id')
  const leftovers = await import('../src/lib/private-file-leftovers')
  const loggerModule = await import('../src/lib/logger')

  const createHttpServer = spyOn(apiServer, 'createHttpServer')
  createHttpServer.mockImplementation(async () => ({}) as never)

  const cdpConnect = mock(async () => {})
  spyOn(cdpModule.CdpBackend.prototype, 'connect').mockImplementation(
    cdpConnect,
  )

  spyOn(rooDir, 'cleanOldSessions').mockImplementation(async () => {})
  spyOn(rooDir, 'migrateLegacyDataDir').mockImplementation(() => {})
  spyOn(rooDir, 'ensureDataDir').mockImplementation(async () => {})
  spyOn(rooDir, 'writeServerConfig').mockImplementation(async () => {})
  spyOn(rooDir, 'removeServerConfigSync').mockImplementation(() => {})

  const removePrivateFileLeftovers = spyOn(
    leftovers,
    'removePrivateFileLeftovers',
  ).mockImplementation(async () => {})
  // It looks through the real temp folder.
  spyOn(leftovers, 'removeTemporaryFolderLeftovers').mockImplementation(
    async () => {},
  )

  const initializeDb = spyOn(dbModule, 'initializeDb').mockImplementation(
    () =>
      ({
        path: '/tmp/roo-state/db/roo.sqlite',
        migrationsDir: '/tmp/roo-resources/db/migrations',
        sqlite: { close: () => {} },
        db: {},
      }) as never,
  )
  const forgetExcludedPages = spyOn(
    browsingStore,
    'forgetExcludedPages',
  ).mockImplementation(async () => 0)
  spyOn(browsingStore, 'purgeExpired').mockImplementation(async () => 0)
  const installationId = '2e087632-1f4e-4ee7-b8bb-cf8ad53e91a8'
  spyOn(installationIdModule, 'loadOrCreateInstallationId').mockImplementation(
    async () => installationId,
  )
  const identityInitialize = spyOn(
    identityModule.identity,
    'initialize',
  ).mockImplementation(() => {})
  spyOn(identityModule.identity, 'getRooId').mockImplementation(() => 'roo-id')

  const loggerInfo = spyOn(loggerModule.logger, 'info').mockImplementation(
    () => {},
  )
  const loggerWarn = spyOn(loggerModule.logger, 'warn').mockImplementation(
    () => {},
  )
  spyOn(loggerModule.logger, 'debug').mockImplementation(() => {})
  const loggerError = spyOn(loggerModule.logger, 'error').mockImplementation(
    () => {},
  )
  spyOn(loggerModule.logger, 'setLogFile').mockImplementation(() => {})

  const { Application } = await import('../src/main')
  return {
    Application,
    browserModule,
    cdpConnect,
    createHttpServer,
    forgetExcludedPages,
    loggerError,
    loggerInfo,
    loggerWarn,
    initializeDb,
    identityInitialize,
    installationId,
    removePrivateFileLeftovers,
  }
}
