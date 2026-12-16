// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Generation core module.
 * `GenerationApi`, `GenerationRun`, `GenerationRunRegistry`, and `startGeneration` remain strictly private.
 */

export { artifactSaveTarget, artifactTarget } from './artifactTarget.js';
export {
  EMPTY_COMMENT,
  MAX_COMMENT_LENGTH,
  TASK_TYPES,
  isSucceededStatus,
  isTerminalStatus,
  type GenerationTask,
  type TaskArtifact,
  type TaskComment,
  type TaskStatus,
  type TaskType,
} from './generationApi.js';
export { type GenerationSnapshot } from './generationRun.js';
export {
  createGenerationService,
  type GenerationService,
  type CreateGenerationServiceOptions,
  type GenerationStartOptions,
} from './generationService.js';
export {
  OPERATE_FORMATS,
  OperateRequest,
  operateCommand,
  operateFormatOf,
  renderOperateResponse,
} from './operateRequest.js';
export {
  runRefKey,
  type ObservedGenerationRun,
  type RunRef,
} from './runRegistry.js';
export {
  describeSyncIssues,
  type StartGenerationResult,
} from './startGeneration.js';
export {
  decodeGenerationPanelMessage,
  decodeOperatePanelMessage,
  type GenerationPanelMessage,
} from './webviewMessages.js';
