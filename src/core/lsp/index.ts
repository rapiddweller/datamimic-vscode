// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the LSP core module.
 * `LspApi`, document URIs, the stream bridge, and reconnect logic stay private.
 */

export {
  createLspService,
  type LspClientHost,
  type LspClientSession,
  type LspPathMapper,
  type LspService,
  type LspServiceOptions,
  type LspState,
  type LspStatus,
  type LspTarget,
} from './lspService.js';
