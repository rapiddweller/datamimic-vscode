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
  MAX_PREVIEW_ROWS,
  TASK_TYPES,
  isSucceededStatus,
  isTerminalStatus,
  isValidArtifactPath,
  type DispatchResult,
  type GenerationTask,
  type GenerationTaskPage,
  type PreviewContent,
  type TaskArtifact,
  type TaskComment,
  type TaskLog,
  type TaskObservation,
  type TaskStatus,
  type TaskType,
} from './generationApi.js';
export {
  GenerationService,
  type GenerationServiceOptions,
  type GenerationStartOptions,
} from './generationService.js';
export { type GenerationSnapshot } from './generationRun.js';
export {
  OPERATE_FORMATS,
  OperateRequest,
  operateCommand,
  operateFormatOf,
  renderOperateResponse,
  type NotMatchedAction,
  type OperateFormatSpec,
  type OperateOperation,
  type OperateResponse,
  type OperateRow,
} from './operateRequest.js';
export {
  GenerationRunRegistry,
  runRefKey,
  type GenerationRunRegistryOptions,
  type GenerationSnapshotListener,
  type ObservationEndedListener,
  type ObserveRunOptions,
  type ObservedGenerationRun,
  type RunRef,
} from './runRegistry.js';
export {
  areIssuesOverridable,
  describeSyncIssues,
  startGeneration,
  type StartGenerationDecision,
  type StartGenerationInput,
  type StartGenerationResult,
} from './startGeneration.js';
export {
  decodeGenerationPanelMessage,
  decodeOperatePanelMessage,
  type GenerationPanelMessage,
  type OperatePanelMessage,
} from './webviewMessages.js';
