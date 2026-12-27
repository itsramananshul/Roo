import { guardedFetch, readText } from '../stall-guard'
import type { Extracted } from './html-extract'

/** First path segments on github.com that are not repository owners. */
const RESERVED_OWNERS = new Set([
  'about',
  'apps',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'sponsors',
  'team',
  'topics',
  'trending',
  'users',
])

const GITHUB_LIMITS = {
  README_CHARS: 60_000,
  COMMENTS: 100,
  COMMENT_CHARS: 6_000,
} as const

export type GithubTarget =
  | { kind: 'repo'; owner: string; repo: string }
  | { kind: 'issue' | 'pull'; owner: string; repo: string; number: number }

export function parseGithubUrl(raw: string): GithubTarget | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
    return null
  }
  const [owner, repo, section, number, ...rest] = url.pathname
    .split('/')
    .filter(Boolean)
  if (!owner || !repo || RESERVED_OWNERS.has(owner.toLowerCase())) return null
  const cleanRepo = repo.replace(/\.git$/, '')
  if (!section) return { kind: 'repo', owner, repo: cleanRepo }
  if (
    (section === 'issues' || section === 'pull') &&
    number &&
    /^\d+$/.test(number) &&
    (rest.length === 0 || (section === 'pull' && rest[0] === 'files'))
  ) {
    return {
      kind: section === 'pull' ? 'pull' : 'issue',
      owner,
      repo: cleanRepo,
      number: Number(number),
    }
  }
  return null
}

export type JsonFetcher = (
  url: string,
  accept?: string,
) => Promise<{ status: number; body: string }>

/** Unauthenticated public GitHub REST API reads (no user token is sent). */
const fetchGithubPublic: JsonFetcher = async (url, accept) => {
  const { response, watch } = await guardedFetch(url, {
    headers: {
      Accept: accept ?? 'application/vnd.github+json',
      'User-Agent': 'Roo-web_read',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  try {
    return { status: response.status, body: await readText(response, watch) }
  } finally {
    watch.dispose()
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n… (truncated)` : text
}

async function getJson<T>(
  fetcher: JsonFetcher,
  url: string,
): Promise<{ status: number; data?: T }> {
  const response = await fetcher(url)
  if (response.status !== 200) return { status: response.status }
  return { status: 200, data: JSON.parse(response.body) as T }
}

interface RepoJson {
  full_name: string
  description: string | null
  html_url: string
  homepage: string | null
  stargazers_count: number
  forks_count: number
  open_issues_count: number
  language: string | null
  topics?: string[]
  license: { spdx_id?: string; name?: string } | null
  default_branch: string
  pushed_at: string
  archived: boolean
  fork: boolean
}

interface IssueJson {
  title: string
  state: string
  html_url: string
  user: { login: string } | null
  body: string | null
  labels: ({ name?: string } | string)[]
  comments: number
  created_at: string
  closed_at: string | null
  pull_request?: unknown
}

interface CommentJson {
  user: { login: string } | null
  body: string | null
  created_at: string
}

/** Reads a repo/issue/PR through the public API; null means "use the page". */
export async function readGithub(
  target: GithubTarget,
  fetcher: JsonFetcher = fetchGithubPublic,
): Promise<{ extracted: Extracted | null; status: number }> {
  const base = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`
  if (target.kind === 'repo') {
    const repo = await getJson<RepoJson>(fetcher, base)
    if (!repo.data) return { extracted: null, status: repo.status }
    const r = repo.data
    const readme = await fetcher(`${base}/readme`, 'application/vnd.github.raw')
    const lines = [
      `# ${r.full_name}`,
      r.description ? `\n${r.description}\n` : '',
      [
        `Stars: ${r.stargazers_count}`,
        `Forks: ${r.forks_count}`,
        `Open issues: ${r.open_issues_count}`,
        r.language && `Language: ${r.language}`,
        r.license?.spdx_id && `License: ${r.license.spdx_id}`,
        `Default branch: ${r.default_branch}`,
        `Last push: ${r.pushed_at}`,
        r.archived && 'Archived',
        r.fork && 'Fork',
      ]
        .filter(Boolean)
        .join(' · '),
      r.homepage ? `Homepage: ${r.homepage}` : '',
      r.topics?.length ? `Topics: ${r.topics.join(', ')}` : '',
      readme.status === 200
        ? `\n## README\n\n${clip(readme.body, GITHUB_LIMITS.README_CHARS)}`
        : readme.status === 404
          ? '\n(No README available.)'
          : `\n(README could not be loaded: HTTP ${readme.status}.)`,
    ]
    return {
      status: 200,
      extracted: {
        extractor: 'github-api',
        title: r.full_name,
        markdown: lines.filter((line) => line !== '').join('\n'),
      },
    }
  }

  const issue = await getJson<IssueJson>(
    fetcher,
    `${base}/issues/${target.number}`,
  )
  if (!issue.data) return { extracted: null, status: issue.status }
  const i = issue.data
  const comments =
    i.comments > 0
      ? await getJson<CommentJson[]>(
          fetcher,
          `${base}/issues/${target.number}/comments?per_page=${GITHUB_LIMITS.COMMENTS}`,
        )
      : { status: 200, data: [] as CommentJson[] }
  const labels = i.labels
    .map((label) => (typeof label === 'string' ? label : label.name))
    .filter(Boolean)
  const kind = i.pull_request ? 'Pull request' : 'Issue'
  const lines = [
    `# ${i.title} (#${target.number})`,
    `${kind} · ${i.state}${i.closed_at ? ` (closed ${i.closed_at})` : ''} · opened by @${i.user?.login ?? 'unknown'} on ${i.created_at}${labels.length ? ` · labels: ${labels.join(', ')}` : ''}`,
    '',
    clip(i.body?.trim() || '(no description)', GITHUB_LIMITS.COMMENT_CHARS),
  ]
  const list = comments.data ?? []
  if (list.length) {
    lines.push('', `## Comments (${i.comments})`)
    for (const comment of list) {
      lines.push(
        '',
        `### @${comment.user?.login ?? 'unknown'} · ${comment.created_at}`,
        clip(comment.body?.trim() ?? '', GITHUB_LIMITS.COMMENT_CHARS),
      )
    }
    if (i.comments > list.length) {
      lines.push('', `… ${i.comments - list.length} more comments on GitHub.`)
    }
  } else if (i.comments > 0) {
    lines.push(
      '',
      `## Comments (${i.comments})`,
      '',
      `(Comments could not be loaded: HTTP ${comments.status}.)`,
    )
  }
  return {
    status: 200,
    extracted: {
      extractor: 'github-api',
      title: i.title,
      markdown: lines.join('\n'),
    },
  }
}
