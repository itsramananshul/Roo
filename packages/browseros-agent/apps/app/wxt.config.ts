import { REPORTER_EXTENSION_ID } from '@browseros/diagnostics/contract'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'wxt'
import { archiveSourceMaps } from './lib/build/archive-source-maps'
import { LEGACY_AGENT_EXTENSION_ID } from './lib/constants/legacyAgentExtensionId'
import { PRODUCT_WEB_HOST } from './lib/constants/productWebHost'

// biome-ignore lint/style/noProcessEnv: build config file needs env access
const env = process.env

// See https://wxt.dev/api/config.html
// Extension ID will be ljjkjdepjbhlhpenddldhcilghgpbjhl
export default defineConfig({
  outDir: 'dist',
  modules: ['@wxt-dev/module-react'],
  hooks: {
    // All Vite builds (including Sentry uploads) finish before this hook; WXT's
    // ZIP and the release CRX packer then consume the extension without maps.
    'build:done': (wxt, output) => archiveSourceMaps(wxt.config, output),
  },
  manifest: {
    name: 'Roo Assistant',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAt7SLip6G+Lzb8ond+pkiQeBDAGImD7p7ox/nrpaDRj12UuLuVdZ54LggWKBh0PF5+o4WzawLn2yay+zl4Zg1uLaBi9upDwhYWU6ZNEGfnEVDpdd10iDD5jUbMrcD4W9abI/xg42+w7d3wUiYdZ4eIUo+zXfZNKweVOotnWdJpVtnhHcA3wUyyT1fkJ650WrnulptzuYgHC+xEMUo4fDFkUzizf+7s76JKFg2l7vWvQOETTCoL6qf8kwScUWvA7VuPmZtv2cTq6X4A4UFA1IwC3vZcB1G9/eieUgm62M+GpOW+iEb8A5P+FfTcdRTjl6rpd7yeHHnr876NCJE0/1HeQIDAQAB',
    // No update_url: Roo ships with the app as a bundled extension, and an
    // update URL would let Chromium replace it from the BrowserOS CDN.
    // The bug reporter is the only thing that connects in. The account site
    // used to as well, to hand its sign-in result back to the extension.
    externally_connectable: {
      ids: [REPORTER_EXTENSION_ID],
    },
    web_accessible_resources: [
      {
        resources: ['app.html'],
        matches: [
          `https://${PRODUCT_WEB_HOST}/*`,
          `https://*.${PRODUCT_WEB_HOST}/*`,
        ],
        extension_ids: [LEGACY_AGENT_EXTENSION_ID],
      },
    ],
    chrome_url_overrides: {
      newtab: 'app.html',
    },
    options_ui: {
      page: 'app.html#/settings',
      open_in_tab: true,
    },
    action: {
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
      default_title: 'Ask Roo',
    },
    permissions: [
      'system.cpu',
      'system.memory',
      'topSites',
      'storage',
      'unlimitedStorage',
      'scripting',
      'tabs',
      'tabGroups',
      'sidePanel',
      'bookmarks',
      'history',
      'browserOS',
      'alarms',
      'webNavigation',
      'downloads',
      'notifications',
    ],
    host_permissions: ['http://127.0.0.1/*'],
  },
  vite: () => ({
    build: {
      sourcemap: 'hidden',
    },
    plugins: [
      tailwindcss(),
      ...(env.SENTRY_AUTH_TOKEN
        ? [
            sentryVitePlugin({
              org: env.SENTRY_ORG,
              project: env.SENTRY_PROJECT,
              authToken: env.SENTRY_AUTH_TOKEN,
              // archiveSourceMaps retains full maps after every upload finishes.
            }),
          ]
        : []),
    ],
    // Vite's default dependency scan crawls every .html under the root and
    // skips build.outDir, but WXT passes outDir as an absolute path, so the
    // skip never matches. A previous run's dist/chrome-mv3-dev/*.html is then
    // scanned while WXT deletes it, the scan fails with ENOENT, and dev
    // starts without pre-bundled dependencies. Scan only the source pages.
    optimizeDeps: { entries: ['entrypoints/**/*.html'] },
  }),
})
