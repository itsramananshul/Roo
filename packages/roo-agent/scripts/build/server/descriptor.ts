import {
  type BuildProductDescriptor,
  wasmBinaryPlugin,
} from '@roo/build-server-tools'

export const SERVER_BUNDLE_ENTRYPOINT = 'apps/server/src/compiled-bootstrap.ts'

const INLINED_ENV_VARS = ['NODE_ENV', 'LOG_LEVEL'] as const
const CI_INLINE_ENV_DEFAULTS = {
  LOG_LEVEL: 'info',
  NODE_ENV: 'production',
}

export const rooServerBuildProduct: BuildProductDescriptor = {
  label: 'Roo server',
  packageDir: 'apps/server',
  entrypoint: SERVER_BUNDLE_ENTRYPOINT,
  distRoot: 'dist/prod/server',
  rawBinaryBaseName: 'roo-server',
  stagedBinaryBaseName: 'roo-server',
  archiveBaseName: 'roo-server-resources',
  defaultManifestPath: 'scripts/build/config/server-prod-resources.json',
  env: {
    requiredInlineEnvKeys: [],
    inlineEnvKeys: INLINED_ENV_VARS,
    ciInlineEnvDefaults: CI_INLINE_ENV_DEFAULTS,
    defaultR2UploadPrefix: 'artifacts/server',
    defaultR2DownloadPrefix: 'artifacts/vendor',
  },
  bundle: {
    external: ['node-pty'],
    plugins: [wasmBinaryPlugin()],
  },
}
