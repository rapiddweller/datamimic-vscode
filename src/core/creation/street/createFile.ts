// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sleep } from '../../asyncUtils.js';
import { CancellationError, isTransientError } from '../../platformHttp.js';
import type { UploadTaskApi } from '../../workspace/uploadTaskApi.js';
import type { WorkspaceApi } from '../../workspace/workspaceApi.js';
import type { WorkspaceSession } from '../../workspace/workspaceSession.js';
import type { Field } from '../creationFlow.js';
import { type CreationRequest, targetPaths } from './creationRequest.js';

export interface CreatedFile {
  readonly path: string;
  readonly local: string | null;
}

export type PlatformResult =
  | { readonly kind: 'created'; readonly paths: readonly string[] }
  | { readonly kind: 'stillRunning'; readonly taskId: string };

export class UploadFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadFailedError';
  }
}

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_EMBEDDED_BYTES = 1 * 1024 * 1024;
const MAX_POLL_OUTAGES = 5;

/**
 * Executes [request] on the platform. Never writes local files directly; call [pullCreated] afterwards.
 */
export async function createOnPlatform(
  request: CreationRequest,
  api: WorkspaceApi,
  uploads: UploadTaskApi,
  session: WorkspaceSession,
  options: { pollIntervalMs?: number; deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<PlatformResult> {
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadlineMs = options.deadlineMs ?? 5 * 60_000;
  const signal = options.signal;

  if (request.kind === 'fromTemplate') {
    const createdPath = await api.createFromTemplate(
      session.projectId,
      request.dir,
      request.name,
      request.extension,
    );
    return { kind: 'created', paths: [createdPath] };
  }

  const bytes = fs.readFileSync(request.source);
  const taskId = await uploads.start(
    session.projectId,
    request.type,
    request.dir,
    path.basename(request.source),
    bytes,
    request.customFields,
    signal,
  );

  const deadline = Date.now() + deadlineMs;
  let outages = 0;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { kind: 'stillRunning', taskId };
    }
    await sleep(Math.min(pollIntervalMs, remaining), signal);
    if (Date.now() >= deadline) {
      return { kind: 'stillRunning', taskId };
    }

    let status;
    try {
      status = await uploads.status(session.projectId, taskId, signal);
      outages = 0;
    } catch (error) {
      if (error instanceof CancellationError) {
        throw error;
      }
      if (!isTransientError(error)) {
        throw error;
      }
      outages += 1;
      if (outages >= MAX_POLL_OUTAGES) {
        return { kind: 'stillRunning', taskId };
      }
      continue;
    }

    switch (status.kind) {
      case 'running':
        continue;
      case 'succeeded':
        return { kind: 'created', paths: status.paths };
      case 'failed':
        throw new UploadFailedError(status.message);
    }
  }
}

/**
 * Reads a fresh tree from the platform and returns any existing target files or files inside target folders.
 */
export async function existingTargets(
  request: CreationRequest,
  api: WorkspaceApi,
  session: WorkspaceSession,
): Promise<string[]> {
  const tree = await api.tree(session.projectId);
  const targets = targetPaths(request).filter((p) => tree.entry(p)?.kind === 'file');
  const folders = request.kind === 'fromUpload' ? request.folders : [];
  const inFolders = tree.entries
    .filter((entry) => entry.kind === 'file' && folders.some((folder) => entry.path.startsWith(`${folder}/`)))
    .map((entry) => entry.path);
  return Array.from(new Set([...targets, ...inFolders]));
}

export function sourceProblem(source: string): string | null {
  try {
    const stat = fs.statSync(source);
    if (!stat.isFile()) {
      return `The file ${source} does not exist.`;
    }
    fs.accessSync(source, fs.constants.R_OK);
    if (stat.size > MAX_UPLOAD_BYTES) {
      return `The file ${source} is larger than 100 MB.`;
    }
    return null;
  } catch {
    return `The file ${source} does not exist or is not readable.`;
  }
}

export function embeddedProblem(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return `The file ${filePath} cannot be read.`;
    }
    fs.accessSync(filePath, fs.constants.R_OK);
    if (stat.size > MAX_EMBEDDED_BYTES) {
      return `The file ${filePath} is larger than 1 MB.`;
    }
    return null;
  } catch {
    return `The file ${filePath} cannot be read.`;
  }
}

export function embeddedContent(filePath: string): string {
  return fs.readFileSync(filePath).toString('base64');
}

export function withEmbeddedFiles(fields: readonly Field[], values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = { ...values };
  for (const field of fields) {
    if (field.kind !== 'file') {
      continue;
    }
    const rawPath = values[field.id]?.trim();
    if (rawPath) {
      result[field.id] = embeddedContent(rawPath);
    }
  }
  return result;
}

/** Pulls files created on the platform into the local folder via sync. Never throws except CancellationError. */
export async function pullCreated(paths: readonly string[], session: WorkspaceSession): Promise<CreatedFile[]> {
  try {
    await session.refreshTree();
    await session.sync.syncNow();
  } catch (error) {
    if (error instanceof CancellationError) {
      throw error;
    }
    return paths.map((p) => ({ path: p, local: null }));
  }
  return paths.map((p) => ({ path: p, local: localFile(session, p) }));
}

function localFile(session: WorkspaceSession, projectPath: string): string | null {
  const file = session.folder.resolve(projectPath);
  if (!file) {
    return null;
  }
  try {
    const pulled =
      fs.statSync(file).isFile() &&
      session.bases.get(projectPath) !== undefined &&
      !session.sync.isConflict(projectPath);
    return pulled ? file : null;
  } catch {
    return null;
  }
}
