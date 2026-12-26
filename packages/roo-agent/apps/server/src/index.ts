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
import { addLoopbackToNoProxy } from './lib/loopback-no-proxy'
import { printError } from './lib/output-guard'
import { isPortInUseError } from './lib/port-binding'
import { logUnhandledRejection } from './lib/unhandled-rejection'
import { Application } from './main'

process.on('unhandledRejection', logUnhandledRejection)

installAiSdkWarningLogger()
addLoopbackToNoProxy()

const configResult = loadServerConfig()

if (!configResult.ok) {
  printError(configResult.error)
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
  printError('Failed to start server:', error)
  process.exit(EXIT_CODES.GENERAL_ERROR)
}

process.on('SIGINT', () => app.stop('SIGINT'))
process.on('SIGTERM', () => app.stop('SIGTERM'))
