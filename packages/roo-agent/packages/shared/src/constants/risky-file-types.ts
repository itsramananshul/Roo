/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * File types that may be harmful: programs, installers, scripts, and files
 * that start one when opened.
 *
 * This is Chromium's own list, components/safe_browsing/content/resources/
 * download_file_types.asciipb at 155.0.8059.26 (BSD, The Chromium Authors):
 * every type it does not call NOT_DANGEROUS on Windows or on macOS. Both
 * platforms count on both, because a file is often passed on. Update it from
 * there rather than by hand.
 */
const RISKY_EXTENSIONS: ReadonlySet<string> = new Set(
  `
  accda accdb accde accdr action ad ade adp app applescript application
  appref-ms appx appxbundle as asp asx atloc bas bash bat bgi caction cdr
  cer cfg chi chm class cmd com command configprofile cpgz cpi cpl crt crx
  csh dart dc42 definition der diagcab diagcfg diagpkg diskcopy42 dll dmg
  dmgpart drv dvdr dylib efi eml exe fileloc fon ftploc fxp gadget grp hlp
  hta htt img imgpart inetloc inf ini ins internetconnect inx iqy isp isu
  jar jnlp job js jse ksh library-ms lnk local mad maf mag mam manifest maq
  mar mas mat mau mav maw mda mdb mde mdt mdw mdz mht mhtml mmc mobileconfig
  mof mpkg msc msg msh msh1 msh1xml msh2 msh2xml mshxml msi msix msixbundle
  msp mst ndif networkconnect ocx ops osas osax oxt paf partial pax pcd pif
  pkg pl plg prf prg ps1 ps1xml ps2 ps2xml psc1 psc2 psm1 pst py pyc pyd pyo
  pyw pyz pyzw rb reg rels rgs scf scpt scptd scr sct search-ms seplugin
  service settingcontent-ms sh shar shb shs slk smi sparsebundle sparseimage
  spl swf sys tcsh toast u3p udif url vb vbe vbs vbscript vdx vsd vsdm vsdx
  vsmacros vss vssm vssx vst vstm vstx vsw vsx vtx webloc website wflow
  workflow ws wsc wsf wsh xbap xip xll xml xnk xrm-ms xsd xsl
  `
    .trim()
    .split(/\s+/),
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
