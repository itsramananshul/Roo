/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * An error whose message Roo wrote itself. The log keeps it in full, so it
 * must never quote what an agent said.
 */
export class RooAgentError extends Error {}
