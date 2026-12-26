/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Bun macro: runs when Roo's server is bundled and puts the OpenCode plugin
 * into it as text, since the finished server has no source files beside it.
 * Bun.build cannot run inside a macro, so this starts the same bun's `build`.
 */
export function openCodePluginSource(): string {
  const result = Bun.spawnSync(
    [
      process.execPath,
      'build',
      `${import.meta.dir}/opencode-plugin.ts`,
      '--target=node',
      '--format=esm',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to bundle the OpenCode plugin: ${result.stderr.toString()}`,
    )
  }
  return result.stdout.toString()
}
