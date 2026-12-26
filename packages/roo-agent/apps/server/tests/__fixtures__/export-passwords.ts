/**
 * Exports fake passwords and waits to be killed, like another open Roo or one
 * that crashes. Usage: bun export-passwords.ts <baseDir>
 */

import { PasswordExportFiles } from '../../src/lib/browser-import/password-csv'

const { files } = await new PasswordExportFiles(process.argv[2]).write(
  'Microsoft Edge',
  [{ url: 'https://a.example/', username: 'a', password: 'fake' }],
)
console.log(files[0])
setInterval(() => {}, 1000)
