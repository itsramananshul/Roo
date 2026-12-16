// Builds roo.anshullabs.com into dist/: the landing page from src/, and the docs
// pages from the repo's docs/ folder (the same Markdown the README links to).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Marked } from 'marked'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'dist')
// Inside the repo the docs come from docs/ and are copied into content/. A deploy
// uploads only this folder, so there the build reads content/ instead.
const repoDocs = join(here, '..', '..', 'docs')
const localDocs = join(here, 'content', 'docs')
const docsDir = existsSync(join(repoDocs, 'docs.json')) ? repoDocs : localDocs
const appAssets = join(here, '..', 'roo-agent', 'apps', 'app')

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

if (docsDir === repoDocs) {
  rmSync(join(here, 'content'), { recursive: true, force: true })
  mkdirSync(join(here, 'content'), { recursive: true })
  cpSync(repoDocs, localDocs, { recursive: true })
  mkdirSync(join(here, 'content', 'brand'), { recursive: true })
  cpSync(join(appAssets, 'assets', 'roo_panda_face.png'), join(here, 'content', 'brand', 'roo-panda.png'))
  cpSync(join(appAssets, 'public', 'geist', 'Geist[wght].woff2'), join(here, 'content', 'brand', 'Geist.woff2'))
  cpSync(join(appAssets, 'public', 'geist-mono', 'GeistMono[wght].woff2'), join(here, 'content', 'brand', 'GeistMono.woff2'))
}

const brand = join(here, 'content', 'brand')
cpSync(join(here, 'src'), out, { recursive: true })
cpSync(join(brand, 'roo-panda.png'), join(out, 'roo-panda.png'))
mkdirSync(join(out, 'fonts'), { recursive: true })
cpSync(join(brand, 'Geist.woff2'), join(out, 'fonts', 'Geist.woff2'))
cpSync(join(brand, 'GeistMono.woff2'), join(out, 'fonts', 'GeistMono.woff2'))
cpSync(join(localDocs, 'images'), join(out, 'docs', 'images'), { recursive: true })

const config = JSON.parse(readFileSync(join(localDocs, 'docs.json'), 'utf8'))

// The site deploys on every push to main, and a release's version bump lands
// on main before the release is published. So the changelog keeps only
// versions GitHub has published; newer ones appear once they are released
// (src/changelog.js adds them live, and the publish triggers a rebuild).
const VERSION_HEADING = /^## v?(\d+)\.(\d+)\.(\d+)\b/
const versionNewer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}
async function newestPublishedVersion() {
  try {
    const response = await fetch('https://api.github.com/repos/itsramananshul/Roo/releases?per_page=30', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'roo-website-build' },
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
    const versions = (await response.json())
      .filter((r) => !r.draft)
      .map((r) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(r.tag_name ?? ''))
      .filter(Boolean)
      .map((m) => [Number(m[1]), Number(m[2]), Number(m[3])])
    return versions.reduce((a, b) => (!a || versionNewer(b, a) ? b : a), null)
  } catch (error) {
    console.warn(`Could not read GitHub releases (${error.message}); the changelog keeps every entry.`)
    return null
  }
}
/** Drops changelog sections for versions newer than `newest`. */
function withoutUnreleased(source, newest) {
  if (!newest) return source
  const kept = []
  let skipping = false
  for (const line of source.split('\n')) {
    const m = VERSION_HEADING.exec(line)
    if (m) skipping = versionNewer([Number(m[1]), Number(m[2]), Number(m[3])], newest)
    else if (line.startsWith('## ')) skipping = false
    if (!skipping) kept.push(line)
  }
  return kept.join('\n')
}
const newestPublished = await newestPublishedVersion()
const groups = config.navigation.groups

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const slugify = (text) =>
  text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')

// The address search engines should use for every page.
const SITE = 'https://roo.anshullabs.com'
const pageUrl = (slug) => (slug === 'index' ? '/docs' : `/docs/${slug}`)

/** Rewrites a docs link (`side-panel.mdx#x`, `images/a.png`) to its site path. */
function rewriteHref(href) {
  if (/^(https?:|mailto:|#)/.test(href)) return href
  const [path, hash] = href.split('#')
  const clean = path.replace(/^\.\//, '')
  if (clean.endsWith('.mdx') || clean.endsWith('.md')) {
    const slug = clean.replace(/\.mdx?$/, '')
    return pageUrl(slug) + (hash ? `#${hash}` : '')
  }
  if (clean.startsWith('images/')) return `/docs/${clean}`
  if (clean.startsWith('/')) return href
  return href
}

function parseFrontmatter(source) {
  const match = source.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return { meta: {}, body: source }
  const meta = {}
  for (const line of match[1].split('\n')) {
    const m = line.match(/^(\w+):\s*(.*)$/)
    if (!m) continue
    let value = m[2].trim()
    if (/^".*"$/.test(value)) value = value.slice(1, -1)
    meta[m[1]] = value
  }
  return { meta, body: source.slice(match[0].length) }
}

function renderPage(slug) {
  const raw = readFileSync(join(localDocs, `${slug}.mdx`), 'utf8')
  const source = slug === 'changelog' ? withoutUnreleased(raw, newestPublished) : raw
  const { meta, body } = parseFrontmatter(source)
  const toc = []
  const seen = new Map()
  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens)
        let id = slugify(text)
        const n = seen.get(id) ?? 0
        seen.set(id, n + 1)
        if (n) id = `${id}-${n}`
        if (depth === 2 || depth === 3) toc.push({ id, depth, text: text.replace(/<[^>]+>/g, '') })
        return `<h${depth} id="${id}">${text}</h${depth}>\n`
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens)
        const url = rewriteHref(href)
        const external = /^https?:/.test(url)
        return `<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(title)}"` : ''}${external ? ' target="_blank" rel="noopener"' : ''}>${text}</a>`
      },
      image({ href, title, text }) {
        return `<img src="${escapeHtml(rewriteHref(href))}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''} loading="lazy">`
      },
    },
  })
  const html = marked.parse(body)
  return { meta, html, toc }
}

const flat = groups.flatMap((g) => g.pages.map((slug) => ({ slug, group: g.group })))

function navHtml(active) {
  return groups
    .map((g) => {
      const links = g.pages
        .map((slug) => {
          const { meta } = parseFrontmatter(readFileSync(join(localDocs, `${slug}.mdx`), 'utf8'))
          const cls = slug === active ? ' class="active"' : ''
          return `<a href="${pageUrl(slug)}"${cls}>${escapeHtml(meta.title ?? slug)}</a>`
        })
        .join('')
      return `<h5>${escapeHtml(g.group)}</h5>${links}`
    })
    .join('')
}

const template = readFileSync(join(here, 'templates', 'doc.html'), 'utf8')

for (const [i, { slug, group }] of flat.entries()) {
  const { meta, html, toc } = renderPage(slug)
  const prev = flat[i - 1]
  const next = flat[i + 1]
  const titleOf = (s) => parseFrontmatter(readFileSync(join(localDocs, `${s}.mdx`), 'utf8')).meta.title ?? s
  const pager = [
    prev ? `<a href="${pageUrl(prev.slug)}"><small>Previous</small><span>${escapeHtml(titleOf(prev.slug))}</span></a>` : '',
    next ? `<a class="next" href="${pageUrl(next.slug)}"><small>Next</small><span>${escapeHtml(titleOf(next.slug))}</span></a>` : '',
  ].join('')
  const tocHtml = toc.length
    ? `<b>On this page</b>${toc.map((t) => `<a href="#${t.id}"${t.depth === 3 ? ' class="sub"' : ''}>${escapeHtml(t.text)}</a>`).join('')}`
    : ''
  const page = template
    .replaceAll('{{title}}', escapeHtml(meta.title ?? slug))
    .replaceAll('{{description}}', escapeHtml(meta.description ?? ''))
    .replaceAll('{{url}}', `${SITE}${pageUrl(slug)}`)
    .replace('{{group}}', escapeHtml(group))
    .replace('{{nav}}', navHtml(slug))
    .replace('{{toc}}', tocHtml)
    .replace('{{pager}}', pager)
    .replace('{{content}}', html)
    // The changelog also lists releases published since this build (src/changelog.js).
    .replace('</body>', slug === 'changelog' ? '<script src="/changelog.js" defer></script>\n</body>' : '</body>')
  const dest = slug === 'index' ? join(out, 'docs', 'index.html') : join(out, 'docs', `${slug}.html`)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, page)
}

// Search engines: every page, and where the list of pages is.
const today = new Date().toISOString().slice(0, 10)
const urls = ['/', ...flat.map(({ slug }) => pageUrl(slug))]
writeFileSync(
  join(out, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${SITE}${u === '/' ? '/' : u}</loc><lastmod>${today}</lastmod></url>`).join('\n')}
</urlset>
`,
)
writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${SITE}/sitemap.xml\n`)

console.log(`Built the landing page and ${flat.length} docs pages into dist/`)
