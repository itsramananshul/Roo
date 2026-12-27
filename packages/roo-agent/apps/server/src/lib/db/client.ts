/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Database as BunDatabase } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { sql } from 'drizzle-orm/sql'
import { logger } from '../logger'
import { keepLostLog } from './damaged/lost-log'
import {
  finishReplacement,
  noteDamage,
  noteForNextStart,
  type ReplaceOptions,
  replaceIfDamaged,
} from './damaged/replace-damaged-database'
import { onUnreadableMessages } from './damaged/stored-messages'
import * as schema from './schema'

export type RooDatabase = BunSQLiteDatabase<typeof schema> & {
  $client: BunDatabase
}

interface DrizzleJournalEntry {
  tag: string
}

export interface DbHandle {
  path: string
  migrationsDir: string | null
  sqlite: BunDatabase
  db: RooDatabase
}

export interface OpenDbOptions {
  dbPath: string
  resourcesDir?: string
  migrationsDir?: string
  runMigrations?: boolean
  /** Roo stored data here before, so an empty database file is a loss. */
  usedBefore?: boolean
}

/** How long a write waits for another process's write to finish. */
const BUSY_TIMEOUT_MS = 5_000

/** How long opening waits: another Roo may be updating the whole database. */
const OPEN_TIMEOUT_MS = 30_000
const OPEN_RETRY_MS = 20

/** The list of applied migrations, as Drizzle's own migrator creates it. */
const CREATE_MIGRATION_LIST = `
        CREATE TABLE IF NOT EXISTS __drizzle_migrations (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at numeric
        )
      `

const sourceMigrationsDir = fileURLToPath(
  new URL('./migrations', import.meta.url),
)

/** Opens Roo SQLite and applies checked-in Drizzle migrations before callers use the DB. */
export function openRooDatabase(options: OpenDbOptions): DbHandle {
  const migrationsDir = resolveMigrationsDir(options)
  mkdirSync(dirname(options.dbPath), { recursive: true })

  const { dbPath } = options
  const replacing: ReplaceOptions = {
    dbPath,
    usedBefore: options.usedBefore,
    migrationTimes: migrationsDir
      ? readMigrationFiles({ migrationsFolder: migrationsDir }).map(
          (migration) => migration.folderMillis,
        )
      : currentMigrationHistory.map((migration) => migration.createdAt),
    createTables: (target, upTo) =>
      createEmptySchema(target, migrationsDir, upTo),
    createTablesOtherWay: bootstrapCurrentSchema,
  }
  // Before anything opens the file for writing: SQLite changes a damaged
  // database, and can delete its log, by opening and closing it.
  const isNew = replaceIfDamaged(replacing)
  if (!isNew) keepLostLog(dbPath)
  let sqlite: BunDatabase
  try {
    sqlite = openAndUpdate(options, migrationsDir)
  } catch (error) {
    // Once per start: a new database that fails as well is not replaced again.
    if (isNew || !replaceIfDamaged(replacing, error)) throw error
    sqlite = openAndUpdate(options, migrationsDir)
  }
  finishReplacement({ dbPath, sqlite })
  watchForDamage(sqlite, dbPath)
  onUnreadableMessages(() =>
    noteForNextStart(dbPath, 'The text of a chat is broken'),
  )

  return {
    path: dbPath,
    migrationsDir,
    sqlite,
    db: drizzle(sqlite, { schema }),
  }
}

/** Opens the file for use and applies the migrations it lacks. */
function openAndUpdate(
  options: OpenDbOptions,
  migrationsDir: string | null,
): BunDatabase {
  const sqlite = new BunDatabase(options.dbPath)
  const tracked = trackStatements(sqlite)
  try {
    // Two Roos can share this file (a second install, or one still closing).
    // SQLite's default is not to wait at all, so one write would fail the other.
    sqlite.exec(`PRAGMA busy_timeout = ${OPEN_TIMEOUT_MS}`)
    useWriteAheadLog(sqlite)
    sqlite.exec('PRAGMA foreign_keys = ON')
    sqlite.exec('PRAGMA secure_delete = ON')

    if (options.runMigrations !== false) {
      if (migrationsDir) {
        applyMigrations(drizzle(sqlite, { schema }), migrationsDir)
      } else {
        logger.warn(
          'Drizzle migrations unavailable; bootstrapping current schema',
          {
            dbPath: options.dbPath,
          },
        )
        bootstrapCurrentSchema(sqlite)
      }
    }
    sqlite.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    return sqlite
  } catch (error) {
    tracked.finalizeAll()
    sqlite.close()
    throw error
  } finally {
    tracked.stop()
  }
}

/**
 * Notes the statements made until `stop`. One that is not finalized keeps the
 * file open after close(), and Windows can't move an open file.
 */
function trackStatements(sqlite: BunDatabase) {
  const statements: Array<{ finalize: () => void }> = []
  const { prepare } = sqlite
  sqlite.prepare = ((...args: Parameters<typeof prepare>) => {
    const statement = prepare.apply(sqlite, args)
    statements.push(statement)
    return statement
  }) as typeof prepare
  return {
    finalizeAll: () => {
      for (const statement of statements) statement.finalize()
    },
    stop: () => {
      sqlite.prepare = prepare
    },
  }
}

/**
 * Turns on WAL. SQLite never waits when it switches a new file over, whatever
 * the busy timeout says, so two Roos creating it together need this loop.
 */
function useWriteAheadLog(sqlite: BunDatabase): void {
  const giveUpAt = performance.now() + OPEN_TIMEOUT_MS
  while (true) {
    try {
      sqlite.exec('PRAGMA journal_mode = WAL')
      return
    } catch (error) {
      const { code } = error as { code?: string }
      const busy = code?.startsWith('SQLITE_BUSY')
      if (!busy || performance.now() >= giveUpAt) throw error
      Bun.sleepSync(OPEN_RETRY_MS)
    }
  }
}

/**
 * Applies the migrations this database lacks, all or none of them.
 *
 * Drizzle's own migrate() looks up the last applied migration before it takes
 * the write lock. A second Roo starting at the same moment then waits, and runs
 * the same migrations again. Here the lookup that counts happens under the lock.
 */
function applyMigrations(db: RooDatabase, migrationsDir: string): void {
  const migrations = readMigrationFiles({ migrationsFolder: migrationsDir })
  const pending = () => {
    const last = lastMigrationTime(db)
    return migrations.filter(
      ({ folderMillis }) => last === null || last < folderMillis,
    )
  }
  // An up-to-date database opens without waiting for anyone's write.
  if (pending().length === 0) return

  db.transaction(
    (tx) => {
      tx.run(sql.raw(CREATE_MIGRATION_LIST))
      for (const migration of pending()) {
        for (const statement of migration.sql) tx.run(sql.raw(statement))
        tx.run(
          sql`INSERT INTO __drizzle_migrations ("hash", "created_at") VALUES (${migration.hash}, ${migration.folderMillis})`,
        )
      }
    },
    { behavior: 'immediate' },
  )
}

/** When the newest applied migration was made; null for a new database. */
function lastMigrationTime(db: RooDatabase): number | null {
  const table = db.get(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`,
  )
  if (!table) return null
  const [last] = db.values<[number | string | null]>(
    sql`SELECT max(created_at) FROM __drizzle_migrations`,
  )
  return last?.[0] == null ? null : Number(last[0])
}

/**
 * Creates Roo's tables as they were after migration `upTo` (all when null),
 * with those migrations marked as applied. A later normal open runs the rest.
 */
function createEmptySchema(
  sqlite: BunDatabase,
  migrationsDir: string | null,
  upTo: number | null,
): void {
  if (!migrationsDir) {
    bootstrapCurrentSchema(sqlite)
    return
  }
  sqlite.exec(CREATE_MIGRATION_LIST)
  for (const migration of readMigrationFiles({
    migrationsFolder: migrationsDir,
  })) {
    if (upTo !== null && migration.folderMillis > upTo) continue
    for (const statement of migration.sql) sqlite.exec(statement)
    sqlite
      .query(
        'INSERT INTO __drizzle_migrations ("hash", "created_at") VALUES (?, ?)',
      )
      .run(migration.hash, migration.folderMillis)
  }
}

/**
 * Damage in a page that startup does not read shows up in a later query. That
 * query still fails, and the next start then checks and repairs the file.
 */
function watchForDamage(sqlite: BunDatabase, dbPath: string): void {
  const watched = <Args extends unknown[], Result>(
    call: (...args: Args) => Result,
  ) => {
    return (...args: Args): Result => {
      try {
        return call(...args)
      } catch (error) {
        noteDamage(dbPath, error)
        throw error
      }
    }
  }
  const prepare = watched(sqlite.prepare.bind(sqlite))
  // Drizzle runs every query through prepare().
  sqlite.prepare = ((...args: Parameters<typeof prepare>) => {
    const statement = prepare(...args)
    statement.run = watched(statement.run.bind(statement))
    statement.all = watched(statement.all.bind(statement))
    statement.get = watched(statement.get.bind(statement))
    statement.values = watched(statement.values.bind(statement))
    return statement
  }) as typeof sqlite.prepare
}

/** Resolves migrations from explicit test paths, packaged resources, or the source tree. */
export function resolveMigrationsDir(
  options: Pick<OpenDbOptions, 'migrationsDir' | 'resourcesDir'> = {},
): string | null {
  if (options.migrationsDir) {
    if (hasCompleteMigrationSet(options.migrationsDir)) {
      return options.migrationsDir
    }
    logger.warn(
      'Configured Drizzle migrations directory is missing or incomplete; bootstrapping current schema',
      { migrationsDir: options.migrationsDir },
    )
    return null
  }

  const candidates = [
    options.resourcesDir
      ? join(options.resourcesDir, 'db', 'migrations')
      : null,
    sourceMigrationsDir,
  ].filter((candidate): candidate is string => Boolean(candidate))

  for (const candidate of candidates) {
    if (hasCompleteMigrationSet(candidate)) return candidate
  }

  return null
}

/** Accepts only migration folders Drizzle can read without filesystem errors. */
function hasCompleteMigrationSet(migrationsDir: string): boolean {
  const journal = readDrizzleJournal(
    join(migrationsDir, 'meta', '_journal.json'),
  )
  if (!journal) return false

  const journalTags = new Set(journal.entries.map((entry) => entry.tag))
  if (
    !currentMigrationHistory.every((migration) =>
      journalTags.has(migration.tag),
    )
  ) {
    return false
  }

  return journal.entries.every((entry) =>
    existsSync(join(migrationsDir, `${entry.tag}.sql`)),
  )
}

function readDrizzleJournal(
  journalPath: string,
): { entries: DrizzleJournalEntry[] } | null {
  if (!existsSync(journalPath)) return null

  try {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as unknown
    if (!isDrizzleJournal(journal)) return null
    return journal
  } catch {
    return null
  }
}

function isDrizzleJournal(
  value: unknown,
): value is { entries: DrizzleJournalEntry[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'entries' in value &&
    Array.isArray(value.entries) &&
    value.entries.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        'tag' in entry &&
        typeof entry.tag === 'string',
    )
  )
}

/** Creates the current schema when packaged builds lack migration files, and marks those migrations applied. */
function bootstrapCurrentSchema(sqlite: BunDatabase): void {
  // It reads before it writes, and SQLite does not wait for the write lock then.
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    for (const statement of currentSchemaStatements) {
      sqlite.exec(statement)
    }
    // `CREATE TABLE IF NOT EXISTS` never touches a table that already exists,
    // so a database created before a column was added (by real migrations or
    // by an older bootstrap) keeps its old shape. Each column a later
    // migration added is checked and added here, or the bootstrap would mark
    // that migration applied while the column is still missing.
    for (const { table, column, definition } of currentColumnBackfills) {
      const columns = sqlite
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
      if (!columns.some((entry) => entry.name === column)) {
        sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      }
    }
    for (const statement of currentDerivedSchemaStatements) {
      sqlite.exec(statement)
    }
    const insertMigration = sqlite.prepare(`
      INSERT INTO __drizzle_migrations ("hash", "created_at")
      SELECT ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM __drizzle_migrations
        WHERE created_at = ?
      )
    `)
    for (const migration of currentMigrationHistory) {
      insertMigration.run(
        migration.hash,
        migration.createdAt,
        migration.createdAt,
      )
    }
    sqlite.exec('COMMIT')
  } catch (error) {
    sqlite.exec('ROLLBACK')
    throw error
  }
}

const currentMigrationHistory = [
  {
    tag: '0000_zippy_psylocke',
    hash: 'aadfc2e86410febb11a974d25d99d5f7196aa797d9635ced9a18cd4eeb503b61',
    createdAt: 1777750582590,
  },
  {
    tag: '0001_lazy_orphan',
    hash: '19e693f7b1adcd1d932fa6cf5638b5b158c66ea5de4f154bc59311f4d6f71261',
    createdAt: 1777752799806,
  },
  {
    tag: '0002_chemical_whirlwind',
    hash: '02b11bf1dc34a5a289efd216233a48f0b7b950cfc33eaa7ebe6dcbb15d07f75c',
    createdAt: 1777902205667,
  },
  {
    tag: '0003_scrub_hermes_credentials',
    hash: '34387e59aa1f0d6dc44c95836d2363b72982663c50d05d0c67ee58c211209f52',
    createdAt: 1781916712443,
  },
  {
    tag: '0004_sparkling_carnage',
    hash: '76d3a9d6c383995df79b6d8f66ae1bedd0b97b1f44e90c047d8853666bbcc9fd',
    createdAt: 1785893663690,
  },
  {
    tag: '0005_yellow_riptide',
    hash: '44a8d4afc62cc58f0f958f633e5262331370d1e1538981b69c1ec2cb807a3154',
    createdAt: 1785900211901,
  },
  {
    tag: '0006_add_conversations',
    hash: 'e9a01f94d41f7718c66039a8483302f6db7c7de946f99987a6dd2e78613bce90',
    createdAt: 1786538823114,
  },
  {
    tag: '0007_add_custom_acp_agents',
    hash: '561eb1075d7487ffe0394e587eef7ba35ccd892e3e3b53acace579cb0477576b',
    createdAt: 1787580067090,
  },
  {
    tag: '0008_add_llm_providers_and_scheduled_jobs',
    hash: '1e36c60be880a222ae150858c5248a433556bd974c52164c42d1955e84ba6606',
    createdAt: 1788319873053,
  },
  {
    tag: '0009_add_scheduled_job_runs',
    hash: '188a9503d889be46926bd6d4d660a1c016c90fac71447c25eec73e421b90fc96',
    createdAt: 1788413695569,
  },
  {
    tag: '0010_add_unified_providers_table',
    hash: '9e5731582228e0de16bb28f5465cfd62ec2662822f43122f84b8039dd2c0cf0b',
    createdAt: 1788426799725,
  },
  {
    tag: '0011_drop_split_provider_tables',
    hash: 'eb0fa2687c80caf919248f28cda5cd955e01a671b2104308b4d04ec55d450611',
    createdAt: 1788426855683,
  },
  {
    tag: '0012_add_provider_headers',
    hash: '5e1894d0aebf4a5b708425f565795b01e4efdb997a1e1e6fc6479f229bd022da',
    createdAt: 1788724664440,
  },
  {
    tag: '0013_drop_browseros_provider',
    hash: 'a56bd0e97b0297bf0933b9b06d7e3862957727999762f0834f30e7b42da69a09',
    createdAt: 1790095966768,
  },
  {
    tag: '0014_drop_profile_id',
    hash: 'bc71831be007936b7d04aa24c4496a06517e204a78d35af93935f3fc97eb49f9',
    createdAt: 1790235209541,
  },
  {
    tag: '0015_round_mystique',
    hash: '3bd47898b13d6554422a5605618d19be56f693d6ba318dddad1912daaf8f54b2',
    createdAt: 1796689148341,
  },
  {
    tag: '0016_ambiguous_colleen_wing',
    hash: 'b84dbd84e089291429c8944d833ce5317920a511c28aa47472ab6ef2abd933f4',
    createdAt: 1796690837540,
  },
  {
    tag: '0017_careless_surge',
    hash: 'a998b2e87ed6ca653a44dbbbd6cbe25e8a124a2ddb188565cb12f31a1e189ebb',
    createdAt: 1796691815219,
  },
  {
    tag: '0018_certain_blink',
    hash: 'ab06aa0e8419bb0128c2c97a9f921b06067f936adc552b4508ada5d5cef78738',
    createdAt: 1796796945610,
  },
  {
    tag: '0019_petite_nova',
    hash: '26bc207513a428adaa9f742f06922fe61aafc98b9eafe1406728152c70ec33c7',
    createdAt: 1796800355198,
  },
  {
    tag: '0020_aspiring_annihilus',
    hash: '0996279a42cc6e5c41948d27202d20667cbc7ab1c5b183e3b8a1d9ae3ed6b1cc',
    createdAt: 1796805085673,
  },
  {
    tag: '0021_magical_wasp',
    hash: '74fd4b4ced0cfd30f79b6f7ec561c9974cbb6310bb78d9b431a8a996357e32ca',
    createdAt: 1796814929968,
  },
  {
    tag: '0022_site_recipes',
    hash: '2d0fb6a310137118c3d7a5cea5747d33f3fbadc98818c5484b6c0fba279e1f1f',
    createdAt: 1796844990459,
  },
  {
    tag: '0023_conversation_run_states',
    hash: '13e1809efe9dcef2a396efe14201419fd02d68a16b381764cb5dfbf10dd71906',
    createdAt: 1796846054997,
  },
  {
    tag: '0024_scheduled_job_home_profile',
    hash: 'abd7139be784bcd179e1b79a98771ad8dd020fd56fee852ad4dc390c984297cb',
    createdAt: 1798266141353,
  },
  {
    tag: '0025_conversation_access_mode',
    hash: '279e49866c2ec775b188cd91137d2046767dfd4d7020abf4ecdd8a3b5e6e9a70',
    createdAt: 1798271317129,
  },
  {
    tag: '0026_scheduled_job_days',
    hash: '7489c11ac4e41edf6428c18f2b740c6cd22204ab46f9f7deba9ee0966bb0082b',
    createdAt: 1798273275228,
  },
  {
    tag: '0027_scheduled_job_deleted_provider',
    hash: 'd9c6a300992905c600c9f24c50329e4bfb5fa8e1261c44dd4227ad7b9ea55f31',
    createdAt: 1798303573169,
  },
  {
    tag: '0028_scheduled_run_notices',
    hash: '06ef73ca975312a61c865f7d9bfe561fed33edae0704cbe5ec12dbdeb736fcb5',
    createdAt: 1798306800000,
  },
]

// TODO(nikhil): Remove this fallback once Windows/Linux packaging always includes Drizzle migrations.
const currentSchemaStatements = [
  `
    CREATE TABLE IF NOT EXISTS providers (
      id text PRIMARY KEY NOT NULL,
      kind text NOT NULL,
      type text NOT NULL,
      name text NOT NULL,
      model_id text,
      reasoning_effort text,
      is_default integer DEFAULT false NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      base_url text,
      headers text,
      supports_images integer DEFAULT true NOT NULL,
      context_window integer,
      temperature real DEFAULT 0.2 NOT NULL,
      api_key text,
      access_key_id text,
      secret_access_key text,
      session_token text,
      resource_name text,
      region text,
      reasoning_summary text,
      working_directory text,
      custom_config text,
      CONSTRAINT "providers_llm_requires_model_and_context" CHECK("providers"."kind" <> 'llm' OR ("providers"."model_id" IS NOT NULL AND "providers"."context_window" IS NOT NULL))
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS providers_kind_updated_at_idx
    ON providers (kind, updated_at)
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS providers_one_default
    ON providers (is_default) WHERE "providers"."is_default" = 1
  `,
  `
    CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      query text NOT NULL,
      schedule_type text NOT NULL,
      schedule_time text,
      schedule_interval integer,
      enabled integer DEFAULT true NOT NULL,
      provider_id text,
      deleted_provider_name text,
      last_run_at integer,
      max_retries integer DEFAULT 2 NOT NULL,
      notify_on_failure integer DEFAULT true NOT NULL,
      home_profile_id text,
      home_since integer,
      days_run text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      FOREIGN KEY (provider_id) REFERENCES providers(id) ON UPDATE no action ON DELETE set null
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS scheduled_jobs_enabled_idx
    ON scheduled_jobs (enabled)
  `,
  `
    CREATE TABLE IF NOT EXISTS scheduled_job_runs (
      id text PRIMARY KEY NOT NULL,
      job_id text NOT NULL,
      status text NOT NULL,
      started_at integer NOT NULL,
      completed_at integer,
      result text,
      final_result text,
      execution_log text,
      tool_calls text,
      error text,
      attempt integer DEFAULT 1 NOT NULL,
      diff_from_previous text,
      conversation_id text,
      notices text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      FOREIGN KEY (job_id) REFERENCES scheduled_jobs(id) ON UPDATE no action ON DELETE cascade
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS scheduled_job_runs_job_id_idx
    ON scheduled_job_runs (job_id)
  `,
  `
    CREATE INDEX IF NOT EXISTS scheduled_job_runs_started_at_idx
    ON scheduled_job_runs (started_at)
  `,
  `
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      browseros_id text NOT NULL,
      provider text NOT NULL,
      access_token text NOT NULL,
      refresh_token text NOT NULL,
      expires_at integer NOT NULL,
      email text,
      account_id text,
      updated_at integer NOT NULL,
      PRIMARY KEY (browseros_id, provider)
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS oauth_tokens_browseros_id_idx
    ON oauth_tokens (browseros_id)
  `,
  `
    CREATE TABLE IF NOT EXISTS conversations (
      id text PRIMARY KEY NOT NULL,
      messages text NOT NULL,
      last_user_message text,
      origin text,
      target_type text NOT NULL,
      agent_id text,
      provider_id text,
      model_id text,
      pinned_at integer,
      access_mode text,
      forked_from_conversation_id text,
      forked_from_message_id text,
      last_messaged_at integer NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS conversations_last_messaged_at_idx
    ON conversations (last_messaged_at)
  `,
  `
    CREATE TABLE IF NOT EXISTS conversation_goals (
      conversation_id text PRIMARY KEY NOT NULL,
      goal_text text NOT NULL,
      status text DEFAULT 'active' NOT NULL,
      message text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS playbooks (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      kind text DEFAULT 'skill' NOT NULL,
      domain text,
      description text DEFAULT '' NOT NULL,
      steps text NOT NULL,
      source_conversation_id text,
      use_count integer DEFAULT 0 NOT NULL,
      last_used_at integer,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS playbooks_kind_name_idx
    ON playbooks (kind, name)
  `,
  `
    CREATE INDEX IF NOT EXISTS playbooks_domain_idx ON playbooks (domain)
  `,
  `
    CREATE TABLE IF NOT EXISTS page_watches (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      url text NOT NULL,
      selector text,
      interval_minutes integer DEFAULT 60 NOT NULL,
      enabled integer DEFAULT true NOT NULL,
      notify integer DEFAULT true NOT NULL,
      last_checked_at integer,
      last_changed_at integer,
      last_content_hash text,
      last_content text,
      last_error text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS page_watches_enabled_idx ON page_watches (enabled)
  `,
  `
    CREATE TABLE IF NOT EXISTS page_watch_checks (
      id text PRIMARY KEY NOT NULL,
      watch_id text NOT NULL,
      checked_at integer NOT NULL,
      changed integer NOT NULL,
      content_hash text,
      diff text,
      error text,
      FOREIGN KEY (watch_id) REFERENCES page_watches(id) ON UPDATE no action ON DELETE cascade
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS page_watch_checks_watch_id_idx
    ON page_watch_checks (watch_id)
  `,
  `
    CREATE INDEX IF NOT EXISTS page_watch_checks_checked_at_idx
    ON page_watch_checks (checked_at)
  `,
  // 0016: long-term memory. The FTS tables and their triggers come after the
  // column backfills (see currentDerivedSchemaStatements).
  `
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY NOT NULL,
      summary text NOT NULL,
      topics text NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS conversation_summaries_updated_at_idx
    ON conversation_summaries (updated_at)
  `,
  `
    CREATE TABLE IF NOT EXISTS memory_notes (
      id text PRIMARY KEY NOT NULL,
      text text NOT NULL,
      kind text DEFAULT 'fact' NOT NULL,
      source text DEFAULT 'auto' NOT NULL,
      conversation_id text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      last_used_at integer,
      use_count integer DEFAULT 0 NOT NULL,
      pinned integer DEFAULT false NOT NULL,
      scope text
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS memory_notes_updated_at_idx
    ON memory_notes (updated_at)
  `,
  `
    CREATE INDEX IF NOT EXISTS memory_notes_conversation_id_idx
    ON memory_notes (conversation_id)
  `,
  `
    CREATE TABLE IF NOT EXISTS memory_settings (
      id text PRIMARY KEY NOT NULL,
      notes_enabled integer DEFAULT true NOT NULL,
      history_enabled integer DEFAULT true NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  // 0017: remote access
  `
    CREATE TABLE IF NOT EXISTS remote_devices (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      token_hash text NOT NULL,
      created_at integer NOT NULL,
      last_seen_at integer,
      revoked_at integer
    )
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS remote_devices_token_hash_unique
    ON remote_devices (token_hash)
  `,
  `
    CREATE INDEX IF NOT EXISTS remote_devices_created_at_idx
    ON remote_devices (created_at)
  `,
  `
    CREATE TABLE IF NOT EXISTS remote_settings (
      id text PRIMARY KEY NOT NULL,
      enabled integer DEFAULT false NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  // 0020: browsing memory. Its FTS table and triggers are derived objects
  // (see currentDerivedSchemaStatements).
  `
    CREATE TABLE IF NOT EXISTS browsing_pages (
      id text PRIMARY KEY NOT NULL,
      url text NOT NULL,
      host text NOT NULL,
      title text DEFAULT '' NOT NULL,
      content text NOT NULL,
      visited_at integer NOT NULL,
      visit_count integer DEFAULT 1 NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS browsing_pages_url_unique
    ON browsing_pages (url)
  `,
  `
    CREATE INDEX IF NOT EXISTS browsing_pages_visited_at_idx
    ON browsing_pages (visited_at)
  `,
  `
    CREATE INDEX IF NOT EXISTS browsing_pages_host_idx
    ON browsing_pages (host)
  `,
  `
    CREATE TABLE IF NOT EXISTS browsing_memory_settings (
      id text PRIMARY KEY NOT NULL,
      enabled integer DEFAULT false NOT NULL,
      retention_days integer DEFAULT 90 NOT NULL,
      excluded_domains text NOT NULL,
      paused_hosts text NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  // 0021: the deterministic action cache (lib/action-cache).
  `
    CREATE TABLE IF NOT EXISTS action_cache_entries (
      id text PRIMARY KEY NOT NULL,
      scope text NOT NULL,
      scope_version text DEFAULT '' NOT NULL,
      step_index integer NOT NULL,
      cache_key text NOT NULL,
      instruction text NOT NULL,
      action text NOT NULL,
      url_pattern text DEFAULT '' NOT NULL,
      hit_count integer DEFAULT 0 NOT NULL,
      heal_count integer DEFAULT 0 NOT NULL,
      last_status text DEFAULT 'model' NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS action_cache_scope_step_idx
    ON action_cache_entries (scope, step_index)
  `,
  `
    CREATE INDEX IF NOT EXISTS action_cache_key_idx
    ON action_cache_entries (cache_key)
  `,
  // 0022: site recipes learned from ordinary chats (lib/action-cache/site-recipes).
  `
    CREATE TABLE IF NOT EXISTS site_recipes (
      id text PRIMARY KEY NOT NULL,
      origin text NOT NULL,
      request_key text NOT NULL,
      summary text NOT NULL,
      step_count integer NOT NULL,
      success_count integer DEFAULT 0 NOT NULL,
      failure_count integer DEFAULT 0 NOT NULL,
      failure_streak integer DEFAULT 0 NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      last_used_at integer
    )
  `,
  `
    CREATE UNIQUE INDEX IF NOT EXISTS site_recipes_origin_key_idx
    ON site_recipes (origin, request_key)
  `,
  `
    CREATE INDEX IF NOT EXISTS site_recipes_origin_idx
    ON site_recipes (origin)
  `,
  // 0023: the latest run of each conversation, for resume after a restart.
  `
    CREATE TABLE IF NOT EXISTS conversation_run_states (
      conversation_id text PRIMARY KEY NOT NULL,
      run_id text NOT NULL,
      mode text NOT NULL,
      status text NOT NULL,
      user_request text NOT NULL,
      request_json text NOT NULL,
      resume_count integer DEFAULT 0 NOT NULL,
      abandoned_reason text,
      started_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS conversation_run_states_status_idx
    ON conversation_run_states (status)
  `,
  `
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at numeric
    )
  `,
]

/**
 * Columns later migrations added to tables that already existed.
 *
 * Every `ALTER TABLE ... ADD` in the migrations belongs here, with the same
 * definition, so a database that predates the column gains it before the
 * bootstrap marks that migration applied. The schema-drift test compares a
 * bootstrapped database with a migrated one and fails when one is missing.
 */
const currentColumnBackfills: ReadonlyArray<{
  table: string
  column: string
  definition: string
}> = [
  // 0012
  { table: 'providers', column: 'headers', definition: 'text' },
  // 0015
  { table: 'conversations', column: 'provider_id', definition: 'text' },
  { table: 'conversations', column: 'model_id', definition: 'text' },
  { table: 'conversations', column: 'pinned_at', definition: 'integer' },
  // 0019
  {
    table: 'conversations',
    column: 'forked_from_conversation_id',
    definition: 'text',
  },
  {
    table: 'conversations',
    column: 'forked_from_message_id',
    definition: 'text',
  },
  { table: 'memory_notes', column: 'scope', definition: 'text' },
  {
    table: 'scheduled_job_runs',
    column: 'attempt',
    definition: 'integer DEFAULT 1 NOT NULL',
  },
  {
    table: 'scheduled_job_runs',
    column: 'diff_from_previous',
    definition: 'text',
  },
  {
    table: 'scheduled_jobs',
    column: 'max_retries',
    definition: 'integer DEFAULT 2 NOT NULL',
  },
  {
    table: 'scheduled_jobs',
    column: 'notify_on_failure',
    definition: 'integer DEFAULT true NOT NULL',
  },
  // 0024
  { table: 'scheduled_jobs', column: 'home_profile_id', definition: 'text' },
  { table: 'scheduled_jobs', column: 'home_since', definition: 'integer' },
  // 0025
  { table: 'conversations', column: 'access_mode', definition: 'text' },
  // 0026
  { table: 'scheduled_jobs', column: 'days_run', definition: 'text' },
  // 0027
  {
    table: 'scheduled_jobs',
    column: 'deleted_provider_name',
    definition: 'text',
  },
  // 0028
  {
    table: 'scheduled_job_runs',
    column: 'conversation_id',
    definition: 'text',
  },
  { table: 'scheduled_job_runs', column: 'notices', definition: 'text' },
]

/**
 * Schema objects that index other tables' content: 0016's full-text indexes
 * over memory notes and conversation summaries, 0020's over browsing pages,
 * and the triggers that keep
 * them in sync. They run after the column backfills, and their DDL matches the
 * migration so a bootstrapped database searches the same way a migrated one
 * does.
 */
const currentDerivedSchemaStatements = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(text, content='memory_notes', content_rowid='rowid', tokenize='unicode61')",
  "CREATE VIRTUAL TABLE IF NOT EXISTS conversation_summaries_fts USING fts5(summary, topics, content='conversation_summaries', content_rowid='rowid', tokenize='unicode61')",
  `
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_ai AFTER INSERT ON memory_notes BEGIN
      INSERT INTO memory_notes_fts(rowid, text) VALUES (new.rowid, new.text);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_ad AFTER DELETE ON memory_notes BEGIN
      INSERT INTO memory_notes_fts(memory_notes_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_au AFTER UPDATE ON memory_notes BEGIN
      INSERT INTO memory_notes_fts(memory_notes_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO memory_notes_fts(rowid, text) VALUES (new.rowid, new.text);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS conversation_summaries_fts_ai AFTER INSERT ON conversation_summaries BEGIN
      INSERT INTO conversation_summaries_fts(rowid, summary, topics) VALUES (new.rowid, new.summary, new.topics);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS conversation_summaries_fts_ad AFTER DELETE ON conversation_summaries BEGIN
      INSERT INTO conversation_summaries_fts(conversation_summaries_fts, rowid, summary, topics) VALUES ('delete', old.rowid, old.summary, old.topics);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS conversation_summaries_fts_au AFTER UPDATE ON conversation_summaries BEGIN
      INSERT INTO conversation_summaries_fts(conversation_summaries_fts, rowid, summary, topics) VALUES ('delete', old.rowid, old.summary, old.topics);
      INSERT INTO conversation_summaries_fts(rowid, summary, topics) VALUES (new.rowid, new.summary, new.topics);
    END
  `,
  // 0020: browsing memory. The update trigger fires only when indexed text
  // changes, so a revisit that only bumps visited_at does not re-index.
  "CREATE VIRTUAL TABLE IF NOT EXISTS browsing_pages_fts USING fts5(title, url, content, content='browsing_pages', content_rowid='rowid', tokenize='unicode61')",
  `
    CREATE TRIGGER IF NOT EXISTS browsing_pages_fts_ai AFTER INSERT ON browsing_pages BEGIN
      INSERT INTO browsing_pages_fts(rowid, title, url, content) VALUES (new.rowid, new.title, new.url, new.content);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS browsing_pages_fts_ad AFTER DELETE ON browsing_pages BEGIN
      INSERT INTO browsing_pages_fts(browsing_pages_fts, rowid, title, url, content) VALUES ('delete', old.rowid, old.title, old.url, old.content);
    END
  `,
  `
    CREATE TRIGGER IF NOT EXISTS browsing_pages_fts_au AFTER UPDATE OF title, url, content ON browsing_pages BEGIN
      INSERT INTO browsing_pages_fts(browsing_pages_fts, rowid, title, url, content) VALUES ('delete', old.rowid, old.title, old.url, old.content);
      INSERT INTO browsing_pages_fts(rowid, title, url, content) VALUES (new.rowid, new.title, new.url, new.content);
    END
  `,
]
