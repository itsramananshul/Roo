import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultDataDirs,
  migrateLegacyData,
  resolveDataDir,
  resolveDbPath,
} from './data-dir'

// Every test works inside a fresh temp "home" and passes its own env, so
// nothing here can reach the real ~/.browseros or ~/.roo.
let home: string
const env = { NODE_ENV: 'production' }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'roo-data-dir-test-'))
})

afterEach(() => {
  chmodSync(home, 0o755)
  rmSync(home, { recursive: true, force: true })
})

function seedLegacy(dir: string, files: Record<string, string>): void {
  mkdirSync(join(dir, 'db'), { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
  }
}

describe('defaultDataDirs', () => {
  it('uses .roo and .browseros in production', () => {
    expect(defaultDataDirs({ home, env })).toEqual({
      current: join(home, '.roo'),
      legacy: join(home, '.browseros'),
    })
  })

  it('uses the -dev names in development', () => {
    expect(defaultDataDirs({ home, env: { NODE_ENV: 'development' } })).toEqual(
      {
        current: join(home, '.roo-dev'),
        legacy: join(home, '.browseros-dev'),
      },
    )
  })
})

describe('resolveDataDir', () => {
  it('prefers ROO_DIR, then the legacy BROWSEROS_DIR', () => {
    expect(resolveDataDir({ home, env: { ROO_DIR: '/x/roo' } })).toBe('/x/roo')
    expect(resolveDataDir({ home, env: { BROWSEROS_DIR: ' /x/old ' } })).toBe(
      '/x/old',
    )
    expect(
      resolveDataDir({
        home,
        env: { ROO_DIR: '/x/roo', BROWSEROS_DIR: '/x/old' },
      }),
    ).toBe('/x/roo')
  })

  it('returns the new directory on a fresh machine', () => {
    expect(resolveDataDir({ home, env })).toBe(join(home, '.roo'))
  })

  it('falls back to the legacy directory until it is moved', () => {
    seedLegacy(join(home, '.browseros'), {})
    expect(resolveDataDir({ home, env })).toBe(join(home, '.browseros'))
  })

  it('does not treat an unrelated ~/.roo as server state', () => {
    mkdirSync(join(home, '.roo', 'rules'), { recursive: true })
    seedLegacy(join(home, '.browseros'), {})
    expect(resolveDataDir({ home, env })).toBe(join(home, '.browseros'))
  })
})

describe('resolveDbPath', () => {
  it('prefers roo.sqlite, falls back to browseros.sqlite', () => {
    const dir = join(home, 'data')
    mkdirSync(join(dir, 'db'), { recursive: true })
    expect(resolveDbPath(dir)).toBe(join(dir, 'db', 'roo.sqlite'))
    writeFileSync(join(dir, 'db', 'browseros.sqlite'), 'old')
    expect(resolveDbPath(dir)).toBe(join(dir, 'db', 'browseros.sqlite'))
    writeFileSync(join(dir, 'db', 'roo.sqlite'), 'new')
    expect(resolveDbPath(dir)).toBe(join(dir, 'db', 'roo.sqlite'))
  })
})

describe('migrateLegacyData', () => {
  it('moves ~/.browseros to ~/.roo and the database with its WAL, once', () => {
    const legacy = join(home, '.browseros')
    seedLegacy(legacy, {
      'db/browseros.sqlite': 'main',
      'db/browseros.sqlite-wal': 'wal',
      'db/browseros.sqlite-shm': 'shm',
      'server.json': '{}',
    })

    const report = migrateLegacyData({ home, env })
    const current = join(home, '.roo')

    expect(report.warnings).toEqual([])
    expect(report.dataDir).toBe(current)
    expect(report.dbPath).toBe(join(current, 'db', 'roo.sqlite'))
    expect(existsSync(legacy)).toBe(false)
    expect(readFileSync(join(current, 'db', 'roo.sqlite'), 'utf8')).toBe('main')
    expect(readFileSync(join(current, 'db', 'roo.sqlite-wal'), 'utf8')).toBe(
      'wal',
    )
    expect(readFileSync(join(current, 'db', 'roo.sqlite-shm'), 'utf8')).toBe(
      'shm',
    )
    expect(existsSync(join(current, 'db', 'browseros.sqlite'))).toBe(false)
    expect(readFileSync(join(current, 'server.json'), 'utf8')).toBe('{}')
    expect(report.moved).toEqual([
      { from: legacy, to: current },
      {
        from: join(current, 'db', 'browseros.sqlite-wal'),
        to: join(current, 'db', 'roo.sqlite-wal'),
      },
      {
        from: join(current, 'db', 'browseros.sqlite-shm'),
        to: join(current, 'db', 'roo.sqlite-shm'),
      },
      {
        from: join(current, 'db', 'browseros.sqlite'),
        to: join(current, 'db', 'roo.sqlite'),
      },
    ])

    const second = migrateLegacyData({ home, env })
    expect(second.moved).toEqual([])
    expect(second.warnings).toEqual([])
    expect(second.dbPath).toBe(join(current, 'db', 'roo.sqlite'))
  })

  it('does nothing on a fresh machine', () => {
    const report = migrateLegacyData({ home, env })
    expect(report).toEqual({
      dataDir: join(home, '.roo'),
      dbPath: join(home, '.roo', 'db', 'roo.sqlite'),
      moved: [],
      warnings: [],
    })
    expect(existsSync(join(home, '.roo'))).toBe(false)
  })

  it('renames only the database inside an explicit ROO_DIR', () => {
    const dataDir = join(home, 'Application Support', 'Roo', 'data')
    seedLegacy(dataDir, { 'db/browseros.sqlite': 'main' })
    seedLegacy(join(home, '.browseros'), { 'db/browseros.sqlite': 'other' })

    const report = migrateLegacyData({
      home,
      env: { ...env, ROO_DIR: dataDir },
    })

    expect(report.dataDir).toBe(dataDir)
    expect(report.dbPath).toBe(join(dataDir, 'db', 'roo.sqlite'))
    expect(readFileSync(report.dbPath, 'utf8')).toBe('main')
    // The default directory is not the one in use, so it is left alone.
    expect(existsSync(join(home, '.browseros', 'db', 'browseros.sqlite'))).toBe(
      true,
    )
    expect(existsSync(join(home, '.roo'))).toBe(false)
  })

  it('honours the legacy BROWSEROS_DIR name for the explicit directory', () => {
    const dataDir = join(home, 'explicit')
    seedLegacy(dataDir, { 'db/browseros.sqlite': 'main' })
    const report = migrateLegacyData({
      home,
      env: { ...env, BROWSEROS_DIR: dataDir },
    })
    expect(report.dbPath).toBe(join(dataDir, 'db', 'roo.sqlite'))
  })

  it('keeps the legacy directory when ~/.roo belongs to something else', () => {
    mkdirSync(join(home, '.roo', 'rules'), { recursive: true })
    const legacy = join(home, '.browseros')
    seedLegacy(legacy, { 'db/browseros.sqlite': 'main' })

    const report = migrateLegacyData({ home, env })

    expect(report.dataDir).toBe(legacy)
    expect(report.dbPath).toBe(join(legacy, 'db', 'roo.sqlite'))
    expect(report.warnings).toHaveLength(1)
    expect(report.warnings[0]).toContain('holds no Roo server state')
    expect(existsSync(join(home, '.roo', 'db'))).toBe(false)
  })

  it('keeps both when both already hold server state', () => {
    seedLegacy(join(home, '.roo'), { 'db/roo.sqlite': 'new' })
    seedLegacy(join(home, '.browseros'), { 'db/browseros.sqlite': 'old' })

    const report = migrateLegacyData({ home, env })

    expect(report.dataDir).toBe(join(home, '.roo'))
    expect(readFileSync(report.dbPath, 'utf8')).toBe('new')
    expect(report.moved).toEqual([])
    expect(
      readFileSync(join(home, '.browseros', 'db', 'browseros.sqlite'), 'utf8'),
    ).toBe('old')
  })

  it('never overwrites an existing roo.sqlite', () => {
    const dataDir = join(home, 'data')
    seedLegacy(dataDir, {
      'db/roo.sqlite': 'new',
      'db/browseros.sqlite': 'old',
    })
    const report = migrateLegacyData({
      home,
      env: { ...env, ROO_DIR: dataDir },
    })
    expect(readFileSync(report.dbPath, 'utf8')).toBe('new')
    expect(report.warnings[0]).toContain('leaving')
  })

  it('falls back to the old paths when the move fails', () => {
    const legacy = join(home, '.browseros')
    seedLegacy(legacy, { 'db/browseros.sqlite': 'main' })
    // A read-only home makes renaming its entries fail with EACCES.
    chmodSync(home, 0o555)

    const report = migrateLegacyData({ home, env })

    // Only the database rename inside the legacy dir happened.
    expect(report.moved).toEqual([
      {
        from: join(legacy, 'db', 'browseros.sqlite'),
        to: join(legacy, 'db', 'roo.sqlite'),
      },
    ])
    expect(report.warnings[0]).toContain('Could not move')
    expect(report.dataDir).toBe(legacy)
    // The database rename inside the legacy dir is still possible.
    expect(report.dbPath).toBe(join(legacy, 'db', 'roo.sqlite'))
  })

  it('rolls back a half-moved database and keeps using the old file', () => {
    const dataDir = join(home, 'data')
    seedLegacy(dataDir, {
      'db/browseros.sqlite': 'main',
      'db/browseros.sqlite-wal': 'wal',
    })
    // A directory squatting on the target name makes the main rename fail
    // after the WAL has already moved.
    mkdirSync(join(dataDir, 'db', 'roo.sqlite-shm'))
    writeFileSync(join(dataDir, 'db', 'browseros.sqlite-shm'), 'shm')

    const report = migrateLegacyData({
      home,
      env: { ...env, ROO_DIR: dataDir },
    })

    expect(report.warnings[0]).toContain('Could not rename')
    expect(report.dbPath).toBe(join(dataDir, 'db', 'browseros.sqlite'))
    expect(
      readFileSync(join(dataDir, 'db', 'browseros.sqlite-wal'), 'utf8'),
    ).toBe('wal')
    expect(existsSync(join(dataDir, 'db', 'roo.sqlite-wal'))).toBe(false)
  })
})
