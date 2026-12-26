// Points each download button at the newest release that has a file for that
// computer: a release can be out for one of them a little earlier. If GitHub
// can't be reached, the buttons keep linking to the releases page.
;(() => {
  const RELEASES_API =
    'https://api.github.com/repos/itsramananshul/Roo/releases?per_page=100'
  const VERSION = /^v?(\d+)\.(\d+)\.(\d+)/
  const compareVersions = (a, b) => {
    const [x, y] = [a, b].map((tag) => VERSION.exec(tag).slice(1).map(Number))
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
  }
  const ua = navigator.userAgent
  const platform = /Windows/i.test(ua) ? 'win' : /Mac/i.test(ua) ? 'mac' : null

  const primaryLabel = document.querySelector('[data-dl-primary-label]')
  if (primaryLabel && platform === 'mac') primaryLabel.textContent = 'Download for Mac'
  if (primaryLabel && platform === 'win') primaryLabel.textContent = 'Download for Windows'

  fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((list) => {
      // By version: GitHub lists releases by date, not by number.
      const releases = list
        .filter((r) => !r.draft && !r.prerelease && VERSION.test(r.tag_name))
        .sort((a, b) => compareVersions(b.tag_name, a.tag_name))
      if (!releases.length) return
      const find = (re) => {
        for (const release of releases) {
          const asset = (release.assets || []).find((a) => re.test(a.name))
          if (asset) return { release, url: asset.browser_download_url }
        }
        return null
      }
      const files = {
        mac: find(/arm64\.dmg$/i),
        win: find(/x64-setup\.exe$/i),
      }
      for (const [key, file] of Object.entries(files)) {
        if (!file) continue
        for (const el of document.querySelectorAll(`[data-dl="${key}"]`)) {
          el.href = file.url
        }
      }
      const own = platform && files[platform]
      const primary = document.querySelector('[data-dl-primary]')
      if (primary && own) primary.href = own.url

      const versionOf = (release) => (release.tag_name || '').replace(/^v/, '')
      const version = versionOf(own ? own.release : releases[0])
      const v = document.querySelector('[data-dl-version]')
      if (v && version) v.textContent = `Version ${version}`
      const newest = versionOf(releases[0])
      const pill = document.querySelector('[data-release-label]')
      if (pill && newest) pill.textContent = `Roo ${newest} is out. See what's new`
    })
    .catch(() => {})
})()
