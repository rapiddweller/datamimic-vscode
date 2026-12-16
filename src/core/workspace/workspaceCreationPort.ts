// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { PlatformTransport } from '../platform/index.js';
import { type UploadFileType, type UploadStatus, UploadTaskApi } from './uploadTaskApi.js';
import { type FileTemplate, WorkspaceApi } from './workspaceApi.js';

/**
 * Narrow capability port exposing only the remote workspace creation and upload operations
 * required by `CreationService`. Keeps `WorkspaceApi` and `UploadTaskApi` private to `workspace`.
 */
export interface WorkspaceCreationPort {
  listTemplates(projectId: string): Promise<FileTemplate[]>;
  listRemoteFilePaths(projectId: string): Promise<readonly string[]>;
  createFromTemplate(projectId: string, dir: string, name: string, extension: string): Promise<string>;
  startUploadTask(
    projectId: string,
    type: UploadFileType,
    dir: string,
    sourceName: string,
    bytes: Uint8Array,
    customFields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string>;
  uploadTaskStatus(projectId: string, taskId: string, signal?: AbortSignal): Promise<UploadStatus>;
}

export function createWorkspaceCreationPort(transport: Pick<PlatformTransport, 'http'>): WorkspaceCreationPort {
  const workspaceApi = new WorkspaceApi(transport.http);
  const uploadsApi = new UploadTaskApi(transport.http);

  return Object.freeze<WorkspaceCreationPort>({
    listTemplates(projectId: string): Promise<FileTemplate[]> {
      return workspaceApi.templates(projectId);
    },
    async listRemoteFilePaths(projectId: string): Promise<readonly string[]> {
      const tree = await workspaceApi.tree(projectId);
      return Object.freeze(
        tree.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path),
      );
    },
    createFromTemplate(projectId: string, dir: string, name: string, extension: string): Promise<string> {
      return workspaceApi.createFromTemplate(projectId, dir, name, extension);
    },
    startUploadTask(projectId, type, dir, sourceName, bytes, customFields, signal): Promise<string> {
      return uploadsApi.start(projectId, type, dir, sourceName, bytes, customFields, signal);
    },
    uploadTaskStatus(projectId: string, taskId: string, signal?: AbortSignal): Promise<UploadStatus> {
      return uploadsApi.status(projectId, taskId, signal);
    },
  });
}
