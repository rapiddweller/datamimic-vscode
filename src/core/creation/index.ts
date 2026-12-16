// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Creation core module.
 * Container flow definitions remain composed only at src/ide/creation/creationCommands.ts.
 */

export { type CreationFlow, type Field } from './creationFlow.js';
export {
  decodeCreationPanelMessage,
  describeCreationFlow,
  validateCreationSubmission,
  type CreationSubmission,
} from './creationMessages.js';
export { CreationService } from './creationService.js';
export {
  UploadFailedError,
  embeddedProblem,
  sourceProblem,
  type CreatedFile,
} from './street/createFile.js';
