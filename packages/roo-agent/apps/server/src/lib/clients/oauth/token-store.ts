/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { and, eq } from 'drizzle-orm'
import type { RooDatabase } from '../../db'
import { type OAuthTokenRow, oauthTokens } from '../../db/schema'
import type {
  OAuthStatus,
  OAuthTokenStore as OAuthTokenStoreContract,
  StoredOAuthTokens,
} from './token-manager'

/** Persists OAuth tokens in the Roo Drizzle database for server-managed LLM providers. */
export class OAuthTokenStore implements OAuthTokenStoreContract {
  constructor(private readonly db: RooDatabase) {}

  upsertTokens(
    rooId: string,
    provider: string,
    tokens: StoredOAuthTokens,
  ): void {
    const row: OAuthTokenRow = {
      rooId,
      provider,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      email: tokens.email ?? null,
      accountId: tokens.accountId ?? null,
      updatedAt: Date.now(),
    }
    this.db
      .insert(oauthTokens)
      .values(row)
      .onConflictDoUpdate({
        target: [oauthTokens.rooId, oauthTokens.provider],
        set: row,
      })
      .run()
  }

  getTokens(rooId: string, provider: string): StoredOAuthTokens | null {
    const row = this.findRow(rooId, provider)
    if (!row) return null
    return {
      accessToken: row.accessToken,
      refreshToken: row.refreshToken,
      expiresAt: row.expiresAt,
      email: row.email ?? undefined,
      accountId: row.accountId ?? undefined,
    }
  }

  deleteTokens(rooId: string, provider: string): void {
    this.db.delete(oauthTokens).where(tokenKey(rooId, provider)).run()
  }

  getStatus(rooId: string, provider: string): OAuthStatus {
    const row = this.findRow(rooId, provider)
    return {
      authenticated: row !== null,
      email: row?.email ?? undefined,
      provider,
      updatedAt: row?.updatedAt,
    }
  }

  private findRow(rooId: string, provider: string): OAuthTokenRow | null {
    return (
      this.db
        .select()
        .from(oauthTokens)
        .where(tokenKey(rooId, provider))
        .get() ?? null
    )
  }
}

function tokenKey(rooId: string, provider: string) {
  return and(eq(oauthTokens.rooId, rooId), eq(oauthTokens.provider, provider))
}
