// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the MCP core module.
 * Token management, credential storage, locks, and the Cursor config file writer stay private.
 */

export {
  McpService,
  createMcpService,
  type CreateMcpServiceOptions,
  type McpDefinition,
  type McpServiceOptions,
  type McpSettings,
  type McpTarget,
} from './mcpService.js';
export { type McpCredentialStore } from './mcpAccess.js';
