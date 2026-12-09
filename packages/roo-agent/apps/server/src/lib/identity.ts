/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
export interface IdentityConfig {
  installId?: string
}

export class IdentityService {
  private rooId: string | null = null

  /** Uses the canonical installation ID, with an ephemeral fallback for damaged state. */
  initialize(config: IdentityConfig): void {
    this.rooId = normalizeInstallId(config.installId) ?? crypto.randomUUID()
  }

  getRooId(): string {
    if (!this.rooId) {
      throw new Error(
        'IdentityService not initialized. Call initialize() first.',
      )
    }
    return this.rooId
  }

  isInitialized(): boolean {
    return this.rooId !== null
  }
}

function normalizeInstallId(installId: string | undefined): string | null {
  return installId && installId.length > 0 ? installId : null
}

export const identity = new IdentityService()
