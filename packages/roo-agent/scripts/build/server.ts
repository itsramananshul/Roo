#!/usr/bin/env bun

import { runProdResourceBuild } from '@roo/build-server-tools'

import { rooServerBuildProduct } from './server/descriptor'

runProdResourceBuild(rooServerBuildProduct, process.argv.slice(2)).catch(
  (error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`\n✗ ${message}\n`)
    process.exit(1)
  },
)
