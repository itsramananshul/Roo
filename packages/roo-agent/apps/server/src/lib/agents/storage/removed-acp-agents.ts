import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CustomAcpAgentConfigSchema } from '@roo/shared/schemas/agent'
import { getDataDir } from '../../data-dir'
import type { AcpAgentDefinition, AcpAgentType } from '../agent-types'

export interface RemovedAcpAgentsStore {
  list(): Promise<AcpAgentDefinition[]>
  add(agent: AcpAgentDefinition): Promise<void>
}

interface StoredRemovedAgent {
  id: string
  name: string
  type: AcpAgentType
  customConfig?: AcpAgentDefinition['customConfig']
}

const FILE_NAME = 'removed-acp-agents.json'

function toStored(agent: AcpAgentDefinition): StoredRemovedAgent {
  return {
    id: agent.id,
    name: agent.name,
    type: agent.type,
    ...(agent.customConfig ? { customConfig: agent.customConfig } : {}),
  }
}

/**
 * Remembers agents the user deleted, so a later CLI scan does not add them
 * back as new. Kept beside the server's other files, not in the providers
 * table, since nothing else reads them.
 */
export class FileRemovedAcpAgentsStore implements RemovedAcpAgentsStore {
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string = getDataDir()) {}

  private get path(): string {
    return join(this.dir, FILE_NAME)
  }

  async list(): Promise<AcpAgentDefinition[]> {
    return this.read()
  }

  async add(agent: AcpAgentDefinition): Promise<void> {
    const write = this.writeQueue.then(async () => {
      const current = await this.read()
      if (current.some((entry) => entry.id === agent.id)) return
      const next = [...current, agent].map(toStored)
      await mkdir(this.dir, { recursive: true })
      const temp = `${this.path}.${process.pid}.tmp`
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      await rename(temp, this.path)
    })
    this.writeQueue = write.then(
      () => undefined,
      () => undefined,
    )
    await write
  }

  private async read(): Promise<AcpAgentDefinition[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return []
    }
    if (!Array.isArray(parsed)) return []
    const now = 0
    return parsed.flatMap((item): AcpAgentDefinition[] => {
      if (!item || typeof item !== 'object') return []
      const raw = item as Partial<StoredRemovedAgent>
      if (
        typeof raw.id !== 'string' ||
        typeof raw.name !== 'string' ||
        (raw.type !== 'claude' && raw.type !== 'codex' && raw.type !== 'custom')
      ) {
        return []
      }
      const customConfig = raw.customConfig
        ? CustomAcpAgentConfigSchema.safeParse(raw.customConfig)
        : undefined
      if (customConfig && !customConfig.success) return []
      return [
        {
          id: raw.id,
          name: raw.name,
          type: raw.type,
          ...(customConfig?.success ? { customConfig: customConfig.data } : {}),
          createdAt: now,
          updatedAt: now,
        },
      ]
    })
  }
}
