// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Workspace core module.
 * Internal collaborators (ProjectSync, LockService, FileSaver, FileBases) remain private.
 */

export { UploadFailure, type UploadState } from './fileSaver.js';
export { type WriteAccess } from './lockService.js';
export { LocksApi, type LockGrant } from './locksApi.js';
export {
  FolderClaimError,
  FolderClaimFailedError,
  FolderInUseError,
  ProjectFolder,
  type FolderIdentity,
  type StoredIdentityResult,
  type SyncClaim,
} from './projectFolder.js';
export { type LocalEditor } from './projectSync.js';
export { UploadFileType, UploadTaskApi, type UploadStatus } from './uploadTaskApi.js';
export {
  DocumentRef,
  WorkspaceApi,
  WorkspaceTree,
  type FileContent,
  type FileTemplate,
  type TreeEntry,
} from './workspaceApi.js';
export { StreamState, type LockProjection, type OwnerRelation } from './workspaceEvents.js';
export {
  parseProjectPath,
  type EditorSaveFailure,
  type EditorSavePort,
  type EditorSaveResult,
  type FileEvent,
  type FileResolution,
  type FileState,
  type FlushOptions,
  type FlushResult,
  type SyncIssue,
  type SyncedFileRef,
  type WorkspacePathMapper,
  type WorkspacePort,
} from './workspacePort.js';
export {
  WorkspaceManager,
  type ConnectedWorkspace,
  type DetectedProjectFolder,
  type PreparedProjectFolder,
  type WorkspaceManagerOptions,
  type WorkspaceManagerUpdateListener,
  type WorkspaceState,
  type WorkspaceStateListener,
} from './workspaceManager.js';
export {
  WorkspaceSession,
  type FileNotice,
  type WorkspaceUpdate,
  type WorkspaceUpdateListener,
} from './workspaceSession.js';
