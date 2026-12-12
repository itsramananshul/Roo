// Points the download buttons at the newest release's files. If GitHub can't be
// reached, the buttons keep linking to the releases page.
;(() => {
  const RELEASE_API =
    'https://api.github.com/repos/itsramananshul/Roo/releases/latest'
  const ua = navigator.userAgent
  const platform = /Windows/i.test(ua) ? 'win' : /Mac/i.test(ua) ? 'mac' : null

  const primaryLabel = document.querySelector('[data-dl-primary-label]')
  if (primaryLabel && platform === 'mac') primaryLabel.textContent = 'Download for Mac'
  if (primaryLabel && platform === 'win') primaryLabel.textContent = 'Download for Windows'

  fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((release) => {
      const assets = release.assets || []
      const find = (re) => assets.find((a) => re.test(a.name))
      const files = {
        mac: find(/arm64\.dmg$/i),
        win: find(/x64-setup\.exe$/i),
      }
      for (const [key, asset] of Object.entries(files)) {
        if (!asset) continue
        for (const el of document.querySelectorAll(`[data-dl="${key}"]`)) {
          el.href = asset.browser_download_url
        }
      }
      const primary = document.querySelector('[data-dl-primary]')
      if (primary && platform && files[platform]) {
        primary.href = files[platform].browser_download_url
      }
      const version = (release.tag_name || '').replace(/^v/, '')
      if (version) {
        const v = document.querySelector('[data-dl-version]')
        if (v) v.textContent = `Version ${version}`
        const pill = document.querySelector('[data-release-label]')
        if (pill) pill.textContent = `Roo ${version} is out. See what's new`
      }
    })
    .catch(() => {})
})()
