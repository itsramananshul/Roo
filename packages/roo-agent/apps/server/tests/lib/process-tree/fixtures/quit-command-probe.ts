/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Starts a command the way a tool does, then stops the server the way the
 * browser does. The command writes its pid to `<dir>/pid`.
 *
 * Usage: ROO_DIR=<throwaway dir> bun quit-command-probe.ts <dir> <tool> <command>
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getDataDir } from '../../../../src/lib/data-dir'
import { Application } from '../../../../src/main'
import { runLimited } from '../../../../src/tools/compute/confine'
import { createBashTool } from '../../../../src/tools/filesystem/bash'
import { runSandboxCommand } from '../../../../src/tools/sandbox/exec'

const [dir = '', tool = '', command = ''] = process.argv.slice(2)
// stop() removes the server's config file: never outside the test's folder.
if (!dir || getDataDir() !== dir)
  throw new Error('ROO_DIR must be the test dir')

const env = { PATH: '/usr/bin:/bin' }
let shellEnded = false
if (tool === 'filesystem_bash') {
  void createBashTool(dir).execute?.(
    { command },
    { toolCallId: 'c', messages: [], context: {} },
  )
} else if (tool === 'code_check') {
  void runLimited({ argv: ['/bin/sh', '-c', command], cwd: dir, env })
} else {
  void runSandboxCommand({ command, cwd: dir, env, confine: false }).then(
    () => {
      shellEnded = true
    },
  )
}

while (!existsSync(join(dir, 'pid'))) await Bun.sleep(20)
while (tool === 'background' && !shellEnded) await Bun.sleep(20)
await Bun.sleep(100)
new Application({} as never).stop('SIGTERM')
