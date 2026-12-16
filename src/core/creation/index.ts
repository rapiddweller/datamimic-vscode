// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Creation core module.
 * Container flow definitions remain composed only at `src/ide/creation/creationCommands.ts`.
 * Internal `CreationRequest`, `TemplateRequest`, and `UploadRequest` structures remain private behind `PreparedCreation`.
 */

export { type CreationFlow, type Field } from './creationFlow.js';
export {
  decodeCreationPanelMessage,
  describeCreationFlow,
  validateCreationSubmission,
  type CreationSubmission,
} from './creationMessages.js';
export {
  createCreationService,
  type CreationService,
  type PreparedCreation,
  type CreateCreationServiceOptions,
  type ExecuteCreationOptions,
  type ExecuteCreationResult,
  type PrepareCreationOptions,
  type PrepareCreationResult,
} from './creationService.js';
export {
  UploadFailedError,
  sourceProblem,
  type CreatedFile,
} from './street/createFile.js';
