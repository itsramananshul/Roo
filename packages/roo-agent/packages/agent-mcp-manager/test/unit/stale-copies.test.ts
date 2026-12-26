import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bind } from '../../src/api'

const HOUR_MS = 60 * 60 * 1000
const SERVER = {
  name: 'roo',
  spec: { transport: 'http' as const, url: 'http://127.0.0.1:1/mcp' },
}

let root: string
let configs: string
let config: string
/** The pid of a process that has ended. */
let endedPid: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-stale-'))
  configs = join(root, 'configs')
  config = join(configs, 'config.json')
  await mkdir(configs)
  await writeFile(config, '{"theme":"dark"}')
  endedPid = spawnSync(process.execPath, ['--version']).pid
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function addFile(
  name: string,
  modified: number,
  dir = configs,
): Promise<string> {
  const file = join(dir, name)
  await writeFile(file, '{"key":"fake"}')
  await utimes(file, new Date(modified), new Date(modified))
  return name
}

function addCopy(
  options: {
    pid?: number
    age?: number
    modified?: number
    base?: string
    dir?: string
  } = {},
): Promise<string> {
  const written = Date.now() - (options.age ?? 2 * HOUR_MS)
  return addFile(
    `${options.base ?? 'config.json'}.tmp-${options.pid ?? endedPid}-${written}`,
    options.modified ?? written,
    options.dir,
  )
}

function connect(configPath = config) {
  return bind(join(root, 'workspace')).link({
    server: SERVER,
    agent: 'cursor',
    configPath,
    allowOverwrite: true,
  })
}

describe('copies left behind by an interrupted write', () => {
  test('are removed when the agent is connected', async () => {
    await addCopy()
    await connect()
    expect(await readdir(configs)).toEqual(['config.json'])
  })

  test('are removed when the config is already up to date', async () => {
    await connect()
    await addCopy()
    await connect()
    expect(await readdir(configs)).toEqual(['config.json'])
  })

  test('are removed when the agent is disconnected', async () => {
    await connect()
    await addCopy()
    await bind(join(root, 'workspace')).disconnect({
      serverName: 'roo',
      agent: 'cursor',
      removeIfLast: true,
    })
    expect(await readdir(configs)).toEqual(['config.json'])
  })

  test.skipIf(process.platform === 'win32')(
    'are removed next to a link and next to the file it leads to',
    async () => {
      const links = join(root, 'links')
      await mkdir(links)
      await symlink(config, join(links, 'link.json'))
      await addCopy()
      await addCopy({ base: 'link.json', dir: links })
      await connect(join(links, 'link.json'))
      expect(await readdir(configs)).toEqual(['config.json'])
      expect(await readdir(links)).toEqual(['link.json'])
    },
  )

  test('stay while the process that wrote them runs', async () => {
    const copy = await addCopy({ pid: process.pid })
    await connect()
    expect(await readdir(configs)).toContain(copy)
  })

  test('stay while they are recent', async () => {
    const copy = await addCopy({ age: HOUR_MS / 2 })
    await connect()
    expect(await readdir(configs)).toContain(copy)
  })

  test('stay when someone changed them later', async () => {
    const copy = await addCopy({ modified: Date.now() - HOUR_MS * 1.5 })
    await connect()
    expect(await readdir(configs)).toContain(copy)
  })

  test('stay when the config itself is missing or empty', async () => {
    const copy = await addCopy()
    await writeFile(config, '')
    await connect()
    expect(await readdir(configs)).toContain(copy)
    await rm(config)
    await connect()
    expect(await readdir(configs)).toContain(copy)
  })

  test.each([
    ['JSON', 'cursor' as const, '{"mcpServers":{"roo":{}},"o":{"k":"fa'],
    ['TOML', 'codex' as const, '[mcp_servers.roo]\nurl = "x"\nk = "fa'],
  ])('stay when the config is %s that was cut off', async (_, agent, text) => {
    const api = bind(join(root, 'workspace'))
    await writeFile(config, '')
    const target = { server: SERVER, agent, configPath: config }
    await api.link(target)
    await writeFile(config, text)
    const copy = await addCopy()
    for (const verb of [
      // Connecting first clears out entries under Roo's old names.
      () => api.unlink({ serverName: 'old-name', agent, configPath: config }),
      () => api.link({ ...target, allowOverwrite: true }),
      () => api.disconnect({ serverName: 'roo', agent }),
      () => api.remove({ serverName: 'roo' }),
    ]) {
      await verb().catch(() => undefined)
      expect((await readdir(configs)).sort()).toEqual(['config.json', copy])
      expect(await readFile(config, 'utf8')).toBe(text)
    }
  })

  test.skipIf(process.platform === 'win32')(
    'stay when they belong to another user',
    async () => {
      const copy = await addCopy()
      const uid = process.getuid?.() ?? 0
      const spy = spyOn(process, 'getuid').mockReturnValue(uid + 1)
      try {
        await connect()
      } finally {
        spy.mockRestore()
      }
      expect(await readdir(configs)).toContain(copy)
    },
  )

  test.skipIf(process.platform === 'win32')(
    "stay while another user's process with that number runs",
    async () => {
      // Process 1 belongs to root: asking after it is refused, not "ended".
      const copy = await addCopy({ pid: 1 })
      await connect()
      expect(await readdir(configs)).toContain(copy)
    },
  )

  test.skipIf(process.platform === 'win32')(
    'are not a link or a pipe with such a name',
    async () => {
      const old = Date.now() - 2 * HOUR_MS
      const link = `config.json.tmp-${endedPid}-${old}`
      const pipe = `config.json.tmp-${endedPid}-${old + 1}`
      const mine = await addFile('mine.json', old)
      await symlink(mine, join(configs, link))
      spawnSync('mkfifo', [join(configs, pipe)])
      const time = new Date(old)
      await lutimes(join(configs, link), time, time)
      await lutimes(join(configs, pipe), time, time)
      await connect()
      expect((await readdir(configs)).sort()).toEqual(
        ['config.json', link, pipe, mine].sort(),
      )
    },
  )

  test('are never confused with other files', async () => {
    const old = Date.now() - 2 * HOUR_MS
    const names = await Promise.all(
      [
        `other.json.tmp-${endedPid}-${old}`,
        `my-config.json.tmp-${endedPid}-${old}`,
        `configXjson.tmp-${endedPid}-${old}`,
        `config.json.tmp-${endedPid}-${old}.bak`,
        `config.json.tmp-${endedPid}-${old}-1`,
        `config.json.tmp-0-${old}`,
        `config.json.tmp-${endedPid}-123`,
        `config.json.tmp.${endedPid}.${old}`,
        'config.json.tmp',
        'config.json.bak',
      ].map((name) => addFile(name, old)),
    )
    const folder = `config.json.tmp-${endedPid}-${old}`
    await mkdir(join(configs, folder))
    await connect()
    expect((await readdir(configs)).sort()).toEqual(
      [...names, folder, 'config.json'].sort(),
    )
  })
})
