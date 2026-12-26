/** Where a config stops being readable, in words that never quote it. */
export interface ConfigDamage {
  line: number
  kind: string
  /** The file is fine as far as known; only our reader cannot take it. */
  unsupported?: true
}

export function damageAt(
  raw: string,
  offset: number,
  kind: string,
): ConfigDamage {
  return { line: raw.slice(0, offset).split('\n').length, kind }
}
