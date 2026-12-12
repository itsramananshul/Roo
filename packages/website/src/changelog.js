// Adds releases published after the site was last built to the top of the
// changelog, read live from GitHub Releases. The built page already lists every
// release up to the last deploy, so this only fills the gap; if GitHub can't be
// reached the page stays as built.
;(() => {
  const RELEASES_API = 'https://api.github.com/repos/itsramananshul/Roo/releases?per_page=20'
  const prose = document.querySelector('article.prose')
  if (!prose) return

  const VERSION = /^v?(\d+)\.(\d+)\.(\d+)/
  const parse = (text) => {
    const m = VERSION.exec((text || '').trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const newer = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
    return false
  }

  const builtHeadings = [...prose.querySelectorAll('h2')]
  const built = builtHeadings.map((h) => parse(h.textContent)).filter(Boolean)
  if (!built.length) return
  const newestBuilt = built.reduce((a, b) => (newer(b, a) ? b : a))

  // Matches the build's heading ids: "0.0.190 · Dec 12, 2026" -> "00190-dec-12-2026".
  const slugify = (text) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
  const dateLabel = (iso) =>
    new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

  // A build whose GitHub check failed keeps every changelog entry; hide any
  // version GitHub hasn't published yet, with its table-of-contents link.
  const hideUnpublished = (releases) => {
    const published = releases
      .filter((r) => !r.draft)
      .map((r) => parse(r.tag_name))
      .filter(Boolean)
    if (!published.length) return
    const newestPublished = published.reduce((a, b) => (newer(b, a) ? b : a))
    for (const heading of builtHeadings) {
      const version = parse(heading.textContent)
      if (!version || !newer(version, newestPublished)) continue
      let node = heading.nextElementSibling
      while (node && node.tagName !== 'H2') {
        node.hidden = true
        node = node.nextElementSibling
      }
      heading.hidden = true
      document.querySelector(`.docs-toc a[href="#${heading.id}"]`)?.setAttribute('hidden', '')
    }
  }

  fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github.html+json' } })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((releases) => {
      hideUnpublished(releases)
      const fresh = releases
        .filter((r) => !r.draft && !r.prerelease && r.published_at)
        .map((r) => ({ release: r, version: parse(r.tag_name) }))
        .filter((r) => r.version && newer(r.version, newestBuilt))
        .sort((a, b) => (newer(a.version, b.version) ? -1 : 1))
      if (!fresh.length) return

      const anchor = builtHeadings[0]
      const toc = document.querySelector('.docs-toc')
      const tocAnchor = toc?.querySelector('a')
      for (const { release, version } of fresh) {
        const title = `${version.join('.')} · ${dateLabel(release.published_at)}`
        const id = slugify(title)

        const heading = document.createElement('h2')
        heading.id = id
        heading.textContent = title
        // body_html is GitHub's own sanitized rendering of the release notes.
        const body = document.createElement('div')
        body.className = 'release-notes'
        body.innerHTML = release.body_html || ''
        // Release notes use their own section headings; keep them under the version.
        for (const h of body.querySelectorAll('h1, h2, h3')) {
          const sub = document.createElement('h4')
          sub.innerHTML = h.innerHTML
          h.replaceWith(sub)
        }
        for (const a of body.querySelectorAll('a[href^="http"]')) {
          a.target = '_blank'
          a.rel = 'noopener'
        }
        anchor.before(heading, body)

        if (toc && tocAnchor) {
          const link = document.createElement('a')
          link.href = `#${id}`
          link.textContent = title
          tocAnchor.before(link)
        }
      }
      // A link to a new release (/docs/changelog#00191-...) arrives before the
      // heading exists; scroll to it now that it does.
      if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView()
    })
    .catch(() => {})
})()
