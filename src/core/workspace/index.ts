// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Workspace core module.
 * Internal collaborators (ProjectSync, LockService, FileSaver, FileBases) remain private.
 */

export { UploadFailure } from './fileSaver.js';
export { LocksApi } from './locksApi.js';
export {
  FolderInUseError,
  ProjectFolder,
  type FolderIdentity,
} from './projectFolder.js';
export { UploadFileType, UploadTaskApi } from './uploadTaskApi.js';
export {
  DocumentRef,
  WorkspaceApi,
  type FileTemplate,
} from './workspaceApi.js';
export { StreamState, type LockProjection, type OwnerRelation } from './workspaceEvents.js';
export {
  parseProjectPath,
  type EditorSavePort,
  type FileNotice,
  type SyncIssue,
  type SyncedFileRef,
  type WorkspacePort,
  type WorkspaceUpdate,
} from './workspacePort.js';
export {
  WorkspaceManager,
  type ConnectedWorkspace,
  type DetectedProjectFolder,
  type WorkspaceState,
} from './workspaceManager.js';
export { WorkspaceSession } from './workspaceSession.js';
