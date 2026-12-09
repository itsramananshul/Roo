/**
 * Bun macro: runs at bundle/transpile time and inlines the in-page autoconsent
 * script as a string, so the compiled server binary carries it without
 * node_modules at runtime. Bun.build cannot run inside a macro, so this
 * shells out to the same bun binary's `build` command.
 */
export function autoconsentInpageScript(): string {
  const entry = `${import.meta.dir}/autoconsent-inpage.ts`
  const result = Bun.spawnSync(
    [
      process.execPath,
      'build',
      entry,
      '--target=browser',
      '--format=iife',
      '--minify',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to bundle the autoconsent in-page script: ${result.stderr.toString()}`,
    )
  }
  return result.stdout.toString()
}
