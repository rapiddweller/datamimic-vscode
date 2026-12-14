// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the LSP core module.
 * The stream bridge, reconnect logic, and hosted API stay private.
 */

export { DocumentUris, LspApi } from './hostedLsp.js';
export {
  LspService,
  type LspClientHost,
  type LspClientSession,
  type LspPathMapper,
  type LspServiceOptions,
  type LspState,
  type LspStatus,
  type LspTarget,
} from './lspService.js';
