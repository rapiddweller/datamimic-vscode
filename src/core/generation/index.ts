// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Generation core module.
 */

export { artifactSaveTarget, artifactTarget } from './artifactTarget.js';
export {
  EMPTY_COMMENT,
  MAX_COMMENT_LENGTH,
  TASK_TYPES,
  isSucceededStatus,
  isTerminalStatus,
  isValidArtifactPath,
  type GenerationTask,
  type TaskArtifact,
  type TaskComment,
  type TaskLog,
  type TaskObservation,
  type TaskStatus,
  type TaskType,
} from './generationApi.js';
export { GenerationService } from './generationService.js';
export { type GenerationSnapshot } from './generationRun.js';
export {
  OPERATE_FORMATS,
  OperateRequest,
  operateCommand,
  operateFormatOf,
  renderOperateResponse,
} from './operateRequest.js';
export {
  GenerationRunRegistry,
  runRefKey,
  type ObservedGenerationRun,
  type RunRef,
} from './runRegistry.js';
export {
  describeSyncIssues,
  startGeneration,
  type StartGenerationResult,
} from './startGeneration.js';
export {
  decodeGenerationPanelMessage,
  decodeOperatePanelMessage,
  type GenerationPanelMessage,
} from './webviewMessages.js';
