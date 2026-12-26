#!/usr/bin/env bun
/**
 * @license
 * Copyright 2025 BrowserOS
 *
 * Roo Server - Entry Point
 */

if (typeof Bun === 'undefined') {
  console.error('Error: This application requires Bun runtime.')
  console.error(
    'Please install Bun from https://bun.sh and run with: bun src/index.ts',
  )
  process.exit(1)
}

// Import polyfills first
import './lib/polyfill'
import { EXIT_CODES } from '@roo/shared/constants/exit-codes'
import { CommanderError } from 'commander'
import { loadServerConfig } from './config'
import { installAiSdkWarningLogger } from './lib/ai-sdk-warnings'
import { logger } from './lib/logger'
import { addLoopbackToNoProxy } from './lib/loopback-no-proxy'
import { isPortInUseError } from './lib/port-binding'
import { Application } from './main'

// A promise nobody awaited that rejects is a bug, but it must not take the
// server down: that ends every task running in every tab at once. Log it and
// keep serving.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', {
    error: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  })
})

installAiSdkWarningLogger()
addLoopbackToNoProxy()

const configResult = loadServerConfig()

if (!configResult.ok) {
  console.error(configResult.error)
  process.exit(EXIT_CODES.GENERAL_ERROR)
}

const app = new Application(configResult.value)

try {
  await app.start()
} catch (error) {
  if (error instanceof CommanderError) {
    process.exit(error.exitCode)
  }
  if (isPortInUseError(error)) {
    process.exit(EXIT_CODES.PORT_CONFLICT)
  }
  console.error('Failed to start server:', error)
  process.exit(EXIT_CODES.GENERAL_ERROR)
}

process.on('SIGINT', () => app.stop('SIGINT'))
process.on('SIGTERM', () => app.stop('SIGTERM'))
