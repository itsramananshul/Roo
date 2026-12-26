/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The endings of files that can run or install something when they are opened,
 * on Windows or on macOS; files that only hold data or settings are not here.
 */
const RISKY_EXTENSIONS: ReadonlySet<string> = new Set(
  [
    // Programs and parts of them
    `
    app application class com cpl dll drv dylib efi exe fxp gadget jar jnlp
    ocx osax paf pif prg scr swf sys u3p xbap
    `,
    // Installers, updates and add-ons
    `
    appinstaller appx appxbundle crx inf inx isu mpkg msi msix msixbundle msp
    mst msu oxt pkg ppkg rgs seplugin xll
    `,
    // Scripts and automations
    `
    action applescript bas bash bat bgi caction cdxml chm cjs cmd command csh
    definition diagcab diagcfg diagpkg hlp hta htt job js jse ksh mjs mof msh
    msh1 msh1xml msh2 msh2xml mshxml osas pl ps1 ps1xml ps2 ps2xml psc1 psc2
    psm1 py pyc pyd pyo pyw pyz pyzw rb reg scpt scptd sct service sh shar
    shortcut tcsh terminal tool vb vbe vbs vbscript wflow workflow ws wsb wsc
    wsf wsh zsh
    `,
    // Shortcuts, which open something else
    `
    appref-ms atloc fileloc ftploc inetloc library-ms lnk mad maf mag mam maq
    mar mas mau mav maw mmc msc rdp scf search-ms settingcontent-ms shb shs
    url webloc website xnk
    `,
    // Certificates and system profiles
    `
    cer configprofile crt der mobileconfig p12 p7b pfx spc
    `,
    // Office files that carry macros or commands
    `
    accda accdb accde accdr ade adp docm dotm iqy mda mdb mde potm ppam ppsm
    pptm sldm slk vsdm vsmacros vssm vstm xla xlam xlsb xlsm xltm
    `,
    // Disk images
    `
    dc42 diskcopy42 dmg dmgpart dvdr img imgpart iso ndif smi
    sparsebundle sparseimage toast udif vhd vhdx
    `,
  ].flatMap((group) => group.trim().split(/\s+/)),
)

/** Invisible and direction-changing characters that can disguise a name. */
const DISGUISE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

const MAX_SHOWN_NAME_CHARS = 120

/**
 * Whether a download with this name may be harmful. Only the last ending
 * decides what a file is, so `invoice.pdf.exe` is a program. The browser has
 * already added the ending that the site's stated type calls for.
 */
export function mayBeHarmful(filename: string): boolean {
  // Windows drops trailing dots and spaces: "setup.exe. " opens as setup.exe.
  const name = filename.replace(DISGUISE, '').replace(/[.\s]+$/, '')
  const dot = name.lastIndexOf('.')
  return dot >= 0 && RISKY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

/** The name as shown to the user; the ending always stays visible. */
export function shownFilename(filename: string): string {
  const name = filename.replace(DISGUISE, '').trim()
  if (name.length <= MAX_SHOWN_NAME_CHARS) return name
  const half = MAX_SHOWN_NAME_CHARS / 2
  return `${name.slice(0, half)}…${name.slice(-half)}`
}
