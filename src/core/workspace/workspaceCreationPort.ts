// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { AuthSessionContext, PlatformHttpClient, PlatformTransport } from '../platform/index.js';
import { type UploadFileType, type UploadStatus, UploadTaskApi } from './uploadTaskApi.js';
import { type FileTemplate, WorkspaceApi } from './workspaceApi.js';

/**
 * Narrow capability port exposing only the remote workspace creation and upload operations
 * required by `CreationService`. Keeps `WorkspaceApi` and `UploadTaskApi` private to `workspace`.
 */
export interface WorkspaceCreationPort {
  /**
   * The same operations, limited to the sign-in of [auth]. A token refresh keeps that sign-in.
   * The calls fail after sign-out, expiry, or a new sign-in. An ended or older [auth] cannot bind a port.
   */
  forContext(auth: AuthSessionContext): WorkspaceCreationPort;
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
  return creationPortOver(transport.http);
}

function creationPortOver(http: PlatformHttpClient): WorkspaceCreationPort {
  const workspaceApi = new WorkspaceApi(http);
  const uploadsApi = new UploadTaskApi(http);

  return Object.freeze<WorkspaceCreationPort>({
    forContext(auth: AuthSessionContext): WorkspaceCreationPort {
      return creationPortOver(http.forContext(auth));
    },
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
