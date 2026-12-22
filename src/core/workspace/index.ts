// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Workspace core module.
 * Concrete collaborators (`WorkspaceSession`, `ProjectFolder`, `ProjectSync`, `LockService`,
 * `FileSaver`, `FileBases`, `WorkspaceApi`, `LocksApi`, `UploadTaskApi`, `WorkspaceEventStream`)
 * remain strictly private inside `src/core/workspace/`.
 */

export { UploadFailure } from './fileSaver.js';
export { FolderInUseError, type FolderIdentity } from './projectFolder.js';
export { type LocalEditor } from './projectSync.js';
export { UploadFileType, type UploadStatus } from './uploadTaskApi.js';
export { DocumentRef, type FileTemplate } from './workspaceApi.js';
export {
  createWorkspaceCreationPort,
  type WorkspaceCreationPort,
} from './workspaceCreationPort.js';
export { StreamState, type OwnerRelation } from './workspaceEvents.js';
export {
  createWorkspaceManager,
  type WorkspaceManager,
  type ConnectedWorkspace,
  type CreateWorkspaceManagerOptions,
  type DetectedProjectFolder,
  type PreparedProjectFolder,
  type WorkspaceState,
} from './workspaceManager.js';
export {
  parseProjectPath,
  type EditorSavePort,
  type FileEvent,
  type FileNotice,
  type FileResolution,
  type FileState,
  type FlushOptions,
  type FlushResult,
  type SyncIssue,
  type SyncedFileRef,
  type WorkspaceFlushPort,
  type WorkspacePathMapper,
  type WorkspacePort,
  type WorkspaceSyncPort,
  type WorkspaceUpdate,
} from './workspacePort.js';
