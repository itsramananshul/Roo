import { env } from '../env'
import { RooAdapter } from './adapter'
import { BROWSER_PREFS } from './prefs'

type FeatureConfig = {
  minRooVersion?: string
  maxRooVersion?: string
  minServerVersion?: string
  maxServerVersion?: string
  requiresAlphaFlag?: boolean
  requiresDevelopmentFlag?: boolean
}

// Voice input was removed because its bundled VAD/ONNX assets made startup
// unpacking too slow. Its UI, recording code, dependencies, and assets were
// removed together.
export enum Feature {
  ALPHA_FEATURES_SUPPORT = 'ALPHA_FEATURES_SUPPORT',
  NEWTAB_CHAT_SUPPORT = 'NEWTAB_CHAT_SUPPORT',
  VERTICAL_TABS_SUPPORT = 'VERTICAL_TABS_SUPPORT',
  CHATGPT_PRO_SUPPORT = 'CHATGPT_PRO_SUPPORT',
  GITHUB_COPILOT_SUPPORT = 'GITHUB_COPILOT_SUPPORT',
  QWEN_CODE_SUPPORT = 'QWEN_CODE_SUPPORT',
  AGENT_HARNESS_SUPPORT = 'AGENT_HARNESS_SUPPORT',
}

const FEATURE_CONFIG: { [K in Feature]: FeatureConfig } = {
  [Feature.ALPHA_FEATURES_SUPPORT]: { requiresAlphaFlag: true },
  [Feature.NEWTAB_CHAT_SUPPORT]: { minRooVersion: '0.40.0.0' },
  [Feature.VERTICAL_TABS_SUPPORT]: { minRooVersion: '0.42.0.0' },
  // The server ships with the app and is never older. Its version setting stays
  // empty, so a minimum server version would hide these sign-ins for everyone.
  [Feature.CHATGPT_PRO_SUPPORT]: {},
  [Feature.GITHUB_COPILOT_SUPPORT]: {},
  [Feature.QWEN_CODE_SUPPORT]: {},
  [Feature.AGENT_HARNESS_SUPPORT]: { minRooVersion: '0.46.0.0' },
}

function hasVersionConstraints(config: FeatureConfig): boolean {
  return Boolean(
    config.minRooVersion ||
      config.maxRooVersion ||
      config.minServerVersion ||
      config.maxServerVersion,
  )
}

function parseVersion(version: string): number[] {
  const parts = version.split('.').map(Number)
  if (parts.length < 2 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid version format: ${version}`)
  }
  return parts
}

function compareVersions(a: number[], b: number[]): number {
  const maxLen = Math.max(a.length, b.length)
  for (let i = 0; i < maxLen; i++) {
    const aVal = a[i] ?? 0
    const bVal = b[i] ?? 0
    if (aVal < bVal) return -1
    if (aVal > bVal) return 1
  }
  return 0
}

function checkVersionConstraints(
  version: number[] | null,
  minVersionStr?: string,
  maxVersionStr?: string,
): boolean {
  if (!version) return false
  if (
    minVersionStr &&
    compareVersions(version, parseVersion(minVersionStr)) < 0
  )
    return false
  if (
    maxVersionStr &&
    compareVersions(version, parseVersion(maxVersionStr)) >= 0
  )
    return false
  return true
}

export function resolveStaticFeatureSupport({
  isDevelopment,
  alphaFeaturesEnabled,
  requiresDevelopmentFlag = false,
  requiresAlphaFlag = false,
}: {
  isDevelopment: boolean
  alphaFeaturesEnabled: boolean
  requiresDevelopmentFlag?: boolean
  requiresAlphaFlag?: boolean
}): boolean | null {
  if (requiresDevelopmentFlag) {
    return isDevelopment
  }
  if (isDevelopment) {
    return true
  }
  if (requiresAlphaFlag) {
    return alphaFeaturesEnabled
  }
  return null
}

export function resolveFeatureStaticSupport({
  feature,
  isDevelopment,
  alphaFeaturesEnabled,
}: {
  feature: Feature
  isDevelopment: boolean
  alphaFeaturesEnabled: boolean
}): boolean | null {
  const config = FEATURE_CONFIG[feature]
  if (!config) return false
  const staticSupport = resolveStaticFeatureSupport({
    isDevelopment,
    alphaFeaturesEnabled,
    requiresDevelopmentFlag: config.requiresDevelopmentFlag,
    requiresAlphaFlag: config.requiresAlphaFlag,
  })
  if (staticSupport !== true) return staticSupport
  if (hasVersionConstraints(config) && !isDevelopment) return null
  return true
}

export type CapabilitiesState = {
  rooVersion: number[] | null
  serverVersion: number[] | null
}

let initPromise: Promise<CapabilitiesState> | null = null

function getStaticFeatureSupport(feature: Feature): boolean | null {
  return resolveFeatureStaticSupport({
    feature,
    isDevelopment: import.meta.env.DEV,
    alphaFeaturesEnabled: env.VITE_ALPHA_FEATURES,
  })
}

async function doInitialize(): Promise<CapabilitiesState> {
  const adapter = RooAdapter.getInstance()
  const state: CapabilitiesState = {
    rooVersion: null,
    serverVersion: null,
  }

  try {
    const versionStr = await adapter.getRooVersion()
    if (versionStr) {
      state.rooVersion = parseVersion(versionStr)
    }
  } catch {}

  try {
    const pref = await adapter.getPref(BROWSER_PREFS.SERVER_VERSION)
    if (pref?.value) {
      state.serverVersion = parseVersion(pref.value)
    }
  } catch {}

  return state
}

function ensureInitialized(): Promise<CapabilitiesState> {
  if (!initPromise) {
    initPromise = doInitialize()
  }
  return initPromise
}

export function checkFeatureSupport(
  state: CapabilitiesState,
  feature: Feature,
): boolean {
  const config = FEATURE_CONFIG[feature]
  if (!config) return false

  const hasRooConstraints = config.minRooVersion || config.maxRooVersion
  if (
    hasRooConstraints &&
    !checkVersionConstraints(
      state.rooVersion,
      config.minRooVersion,
      config.maxRooVersion,
    )
  ) {
    return false
  }

  const hasServerConstraints =
    config.minServerVersion || config.maxServerVersion
  if (
    hasServerConstraints &&
    !checkVersionConstraints(
      state.serverVersion,
      config.minServerVersion,
      config.maxServerVersion,
    )
  ) {
    return false
  }

  return true
}

export const Capabilities = {
  getStaticSupport(feature: Feature): boolean | null {
    return getStaticFeatureSupport(feature)
  },

  async supports(feature: Feature): Promise<boolean> {
    const staticSupport = getStaticFeatureSupport(feature)
    if (staticSupport !== null) return staticSupport
    const state = await ensureInitialized()
    return checkFeatureSupport(state, feature)
  },

  async getRooVersion(): Promise<string | null> {
    const state = await ensureInitialized()
    if (!state.rooVersion) return null
    return state.rooVersion.join('.')
  },

  async getServerVersion(): Promise<string | null> {
    const state = await ensureInitialized()
    if (!state.serverVersion) return null
    return state.serverVersion.join('.')
  },

  async initialize(): Promise<void> {
    await ensureInitialized()
  },

  reset(): void {
    initPromise = null
  },
}

ensureInitialized()
