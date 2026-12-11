// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Creation core module.
 * Container flow definitions remain composed only at src/ide/creation/creationCommands.ts.
 */

export {
  choiceValueIn,
  defaultNameProblem,
  type ChoiceField,
  type ChoiceOption,
  type CreationFlow,
  type Field,
  type FileField,
  type TextField,
} from './creationFlow.js';
export {
  decodeCreationPanelMessage,
  describeCreationFlow,
  validateCreationSubmission,
  type CreationFlowDescriptor,
  type CreationPanelMessage,
  type CreationSubmission,
  type SubmissionValidation,
} from './creationMessages.js';
export {
  CreationService,
  type CreationServiceOptions,
  type ExecuteCreationOptions,
  type ExecuteCreationResult,
  type PrepareCreationOptions,
  type PrepareCreationResult,
} from './creationService.js';
export {
  MAX_EMBEDDED_BYTES,
  MAX_UPLOAD_BYTES,
  UploadFailedError,
  embeddedProblem,
  sourceProblem,
  type CreatedFile,
  type PlatformResult,
} from './street/createFile.js';
export {
  type CreationRequest,
  targetPaths,
} from './street/creationRequest.js';
