/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Shared Browser Context Zod schemas - single source of truth.
 * Use z.infer<> for TypeScript types.
 */

import { z } from 'zod'

/**
 * What the panel reads from a tab at submit time: the visible text, the heading
 * outline and a few metadata fields. Optional on a tab, because a page that
 * cannot be read (a restricted URL, a tab still loading) must not cost the user
 * their message.
 */
export const PageSnapshotSchema: z.ZodObject<{
  url: z.ZodString
  title: z.ZodString
  description: z.ZodOptional<z.ZodString>
  siteName: z.ZodOptional<z.ZodString>
  headings: z.ZodArray<z.ZodObject<{ level: z.ZodNumber; text: z.ZodString }>>
  text: z.ZodString
  textTruncated: z.ZodOptional<z.ZodBoolean>
  textTotalLength: z.ZodOptional<z.ZodNumber>
}> = z.object({
  url: z.string(),
  title: z.string(),
  description: z.string().optional(),
  siteName: z.string().optional(),
  headings: z.array(z.object({ level: z.number(), text: z.string() })),
  text: z.string(),
  textTruncated: z.boolean().optional(),
  textTotalLength: z.number().int().nonnegative().optional(),
})

export type PageSnapshot = z.infer<typeof PageSnapshotSchema>

/**
 * Tab information schema
 */
export const TabSchema: z.ZodObject<{
  id: z.ZodNumber
  url: z.ZodOptional<z.ZodString>
  title: z.ZodOptional<z.ZodString>
  pageId: z.ZodOptional<z.ZodNumber>
  page: z.ZodOptional<typeof PageSnapshotSchema>
}> = z.object({
  id: z.number(),
  url: z.string().optional(),
  title: z.string().optional(),
  pageId: z.number().optional(),
  page: PageSnapshotSchema.optional(),
})

export type Tab = z.infer<typeof TabSchema>

/**
 * Custom MCP server configuration schema
 */
export const CustomMcpServerSchema: z.ZodObject<{
  name: z.ZodString
  url: z.ZodString
}> = z.object({
  name: z.string(),
  url: z.string().url(),
})

export type CustomMcpServer = z.infer<typeof CustomMcpServerSchema>

/**
 * Browser context schema
 * Contains window, tab, and MCP server information for targeting browser operations
 */
export const BrowserContextSchema: z.ZodObject<{
  windowId: z.ZodOptional<z.ZodNumber>
  activeTab: z.ZodOptional<typeof TabSchema>
  selectedTabs: z.ZodOptional<z.ZodArray<typeof TabSchema>>
  tabs: z.ZodOptional<z.ZodArray<typeof TabSchema>>
  enabledMcpServers: z.ZodOptional<z.ZodArray<z.ZodString>>
  customMcpServers: z.ZodOptional<z.ZodArray<typeof CustomMcpServerSchema>>
}> = z.object({
  windowId: z.number().optional(),
  activeTab: TabSchema.optional(),
  selectedTabs: z.array(TabSchema).optional(),
  tabs: z.array(TabSchema).optional(),
  enabledMcpServers: z.array(z.string()).optional(),
  customMcpServers: z.array(CustomMcpServerSchema).optional(),
})

export type BrowserContext = z.infer<typeof BrowserContextSchema>
