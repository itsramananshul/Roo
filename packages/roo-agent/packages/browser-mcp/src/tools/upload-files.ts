/**
 * Which local files a page may receive: exactly the paths the agent named,
 * passed to DOM.setFileInputFiles as-is. `upload`, `drop` and `file_chooser`
 * share this. The page gate asks when they send it (page-gate.ts), so what is
 * sent never differs from what the user was asked about.
 */
export function requestedUploadFiles(args: {
  file?: string
  files?: string[]
}): string[] {
  const all = [
    ...(args.file === undefined ? [] : [args.file]),
    ...(args.files ?? []),
  ]
  return [...new Set(all)]
}
