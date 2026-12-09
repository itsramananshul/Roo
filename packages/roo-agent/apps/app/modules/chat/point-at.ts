/**
 * "Point at it": the user picks an element in the current tab and the
 * composer gets a note naming it (role, name, ref, page) plus a cropped
 * screenshot as an image attachment. The server's /point routes run the
 * picker (apps/server/src/api/routes/point.ts).
 */

export interface PointedElement {
  status: 'picked'
  url: string
  ref?: string
  role: string
  name: string
  tag?: string
  text?: string
  crop?: { data: string; mimeType: string }
}

const MAX_NOTE_NAME = 80

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The composer note for a pick, e.g. `[Pointed at: button "Save" (ref e12) on https://…]`. */
export function pointedNote(picked: PointedElement): string {
  const label = picked.name || picked.text || ''
  const what = `${picked.role || picked.tag || 'element'}${label ? ` "${clip(label, MAX_NOTE_NAME)}"` : ''}`
  const ref = picked.ref ? ` (ref ${picked.ref})` : ''
  const where = picked.url ? ` on ${picked.url}` : ''
  return `[Pointed at: ${what}${ref}${where}]`
}

/** Adds the note to the composer text on its own line, keeping what was typed. */
export function insertPointedNote(input: string, note: string): string {
  if (!input.trim()) return `${note} `
  return `${input.replace(/\s+$/, '')}\n${note} `
}

/** The crop as an image file for the attachment tray, or null without one. */
export function pointedCropFile(picked: PointedElement): File | null {
  if (!picked.crop?.data) return null
  const bytes = Uint8Array.from(atob(picked.crop.data), (char) =>
    char.charCodeAt(0),
  )
  const base =
    clip(picked.name || picked.role || 'element', 40)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'element'
  return new File([bytes], `pointed-${base}.png`, {
    type: picked.crop.mimeType || 'image/png',
  })
}
