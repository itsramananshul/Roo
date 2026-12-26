/**
 * Which local files a page may receive: exactly the paths the agent named,
 * passed to DOM.setFileInputFiles as-is. `upload`, `drop` and `file_chooser`
 * share this, and the page gate asks about the same list, so what is sent
 * never differs from what the user was asked about.
 */
export function requestedUploadFiles(args: {
  file?: string
  files?: string[]
}): string[] {
  return args.files ?? (args.file === undefined ? [] : [args.file])
}
