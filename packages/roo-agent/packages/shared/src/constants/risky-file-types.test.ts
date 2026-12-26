import { describe, expect, it } from 'bun:test'
import { mayBeHarmful, shownFilename } from './risky-file-types'

describe('mayBeHarmful', () => {
  it.each([
    'setup.exe',
    'Setup.MSI',
    'installer.dmg',
    'tool.pkg',
    'run.command',
    'install.sh',
    'macro.ps1',
    'start.bat',
    'app.jar',
    'shortcut.lnk',
    'invoice.pdf.exe',
    'photo.jpg.scr',
    'setup.exe. ',
    'invoice\u202Efdp.exe',
    'setup.ex\u200Be',
  ])('%s may be harmful', (name) => {
    expect(mayBeHarmful(name)).toBe(true)
  })

  it.each([
    'photo.jpg',
    'scan.png',
    'invoice.pdf',
    'setup.exe.pdf',
    'report.docx',
    'data.csv',
    'notes.txt',
    'archive.zip',
    'song.mp3',
    'exe',
    'README',
    '',
  ])('%s is left alone', (name) => {
    expect(mayBeHarmful(name)).toBe(false)
  })
})

describe('shownFilename', () => {
  it('shows a disguised name as it really is', () => {
    expect(shownFilename('invoice\u202Efdp.exe')).toBe('invoicefdp.exe')
  })

  it('keeps the ending of a very long name', () => {
    const shown = shownFilename(`${'a'.repeat(400)}.pdf.exe`)
    expect(shown.length).toBeLessThan(130)
    expect(shown.endsWith('.pdf.exe')).toBe(true)
  })
})
