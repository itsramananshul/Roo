import { execSync } from 'node:child_process'
import { assertSafeTestPort, isTestProcessCommand } from './test-safety'

function commandOf(pid: string): string {
  try {
    return execSync(`ps -p ${pid} -o command=`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

export async function killProcessOnPort(port: number): Promise<void> {
  assertSafeTestPort(port, 'port to clean up')
  try {
    console.log(`Finding process on port ${port}...`)

    const allPids = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .map((pid) => pid.trim())
      .filter(Boolean)
    const pids = allPids.filter((pid) => isTestProcessCommand(commandOf(pid)))
    if (allPids.length > pids.length) {
      console.log(
        `Skipping process(es) on port ${port} not started by tests: ${allPids
          .filter((pid) => !pids.includes(pid))
          .join(', ')}`,
      )
    }

    if (pids.length > 0) {
      const pidList = pids.join(', ')
      console.log(`Terminating test process(es) ${pidList} on port ${port}...`)

      try {
        execSync(`kill -15 ${pids.join(' ')}`, {
          stdio: 'ignore',
        })
        await new Promise((resolve) => setTimeout(resolve, 500))
      } catch {
        execSync(`kill -9 ${pids.join(' ')}`, {
          stdio: 'ignore',
        })
      }

      console.log(`Terminated test process on port ${port}`)
    }
  } catch {
    console.log(`No process found on port ${port}`)
  }

  console.log('Waiting 1 second for port to be released...')
  await new Promise((resolve) => setTimeout(resolve, 1000))
}
