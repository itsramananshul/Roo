export type ChatMode = 'chat' | 'agent'

/**
 * How much autonomy the next turn has. `manual` acts only on explicit orders,
 * `auto` keeps browser and MCP work autonomous while withholding filesystem
 * writes and the shell, and `full` leaves every tool on. Mirrors the server
 * schema `ChatAccessModeSchema`.
 */
export type ChatAccessMode = 'auto' | 'manual' | 'full'
