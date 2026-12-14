// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { AuthSessionContext, ProjectRef } from '../platform/index.js';
import type { FileTemplate, UploadTaskApi, WorkspaceApi, WorkspacePort } from '../workspace/index.js';
import type { CreationFlow } from './creationFlow.js';
import { type CreationSubmission, validateCreationSubmission } from './creationMessages.js';
import {
  type CreatedFile,
  createOnPlatform,
  existingTargets,
  pullCreated,
  withEmbeddedFiles,
} from './street/createFile.js';
import type { CreationRequest } from './street/creationRequest.js';

export interface CreationServiceOptions {
  readonly workspaceApi: WorkspaceApi;
  readonly uploadsApi: UploadTaskApi;
  readonly currentAuthContext: () => AuthSessionContext | null;
}

export interface PrepareCreationOptions {
  readonly flows: readonly CreationFlow[];
  readonly dir: string;
  readonly submission: CreationSubmission;
  readonly project: ProjectRef;
  readonly auth: AuthSessionContext;
  readonly checkExisting?: boolean;
}

export type PrepareCreationResult =
  | { readonly kind: 'ready'; readonly request: CreationRequest; readonly existingTargets: readonly string[] }
  | { readonly kind: 'invalid'; readonly error: string }
  | { readonly kind: 'staleContext'; readonly reason: string };

export interface ExecuteCreationOptions {
  readonly request: CreationRequest;
  readonly workspace: WorkspacePort;
  readonly auth: AuthSessionContext;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
}

export type ExecuteCreationResult =
  | { readonly kind: 'created'; readonly paths: readonly string[]; readonly files: readonly CreatedFile[] }
  | { readonly kind: 'stillRunning'; readonly taskId: string }
  | { readonly kind: 'staleContext'; readonly reason: string };

/**
 * Typed Creation module facade owning template loading, submission validation, embedded file encoding,
 * existing-target checks, platform creation, and post-create sync pull.
 * Binds prepare and execute strictly to the original [ProjectRef] and [AuthSessionContext].
 */
export class CreationService {
  constructor(private readonly options: CreationServiceOptions) {}

  async loadTemplates(project: ProjectRef, auth: AuthSessionContext): Promise<FileTemplate[]> {
    this.assertAuthCurrent(project, auth);
    return this.options.workspaceApi.templates(project.projectId);
  }

  async prepare(input: PrepareCreationOptions): Promise<PrepareCreationResult> {
    if (!this.isAuthValid(input.project, input.auth)) {
      return { kind: 'staleContext', reason: 'Session changed before preparing creation.' };
    }

    const validation = validateCreationSubmission(input.flows, input.dir, input.submission);
    if (!validation.ok) {
      return { kind: 'invalid', error: validation.error };
    }

    let request: CreationRequest;
    try {
      const embeddedValues = withEmbeddedFiles(validation.flow.fields, validation.values);
      request = validation.flow.toRequest(input.dir, validation.name, embeddedValues);
    } catch (error) {
      return { kind: 'invalid', error: error instanceof Error ? error.message : String(error) };
    }

    let existing: string[] = [];
    if (input.checkExisting) {
      existing = await existingTargets(request, this.options.workspaceApi, { projectId: input.project.projectId });
      if (!this.isAuthValid(input.project, input.auth)) {
        return { kind: 'staleContext', reason: 'Session changed while checking existing targets.' };
      }
    }

    return { kind: 'ready', request, existingTargets: existing };
  }

  async execute(input: ExecuteCreationOptions): Promise<ExecuteCreationResult> {
    if (!this.isAuthValid(input.workspace.project, input.auth)) {
      return { kind: 'staleContext', reason: 'Session changed before executing creation.' };
    }

    const platformResult = await createOnPlatform(
      input.request,
      this.options.workspaceApi,
      this.options.uploadsApi,
      input.workspace,
      {
        signal: input.signal,
        pollIntervalMs: input.pollIntervalMs,
        deadlineMs: input.deadlineMs,
      },
    );

    if (platformResult.kind === 'stillRunning') {
      return platformResult;
    }

    const files = await pullCreated(platformResult.paths, input.workspace);
    return { kind: 'created', paths: platformResult.paths, files };
  }

  private isAuthValid(project: ProjectRef, expected: AuthSessionContext): boolean {
    const current = this.options.currentAuthContext();
    return (
      current !== null &&
      current.epoch === expected.epoch &&
      current.origin.equals(expected.origin) &&
      project.origin.equals(expected.origin)
    );
  }

  private assertAuthCurrent(project: ProjectRef, expected: AuthSessionContext): void {
    if (!this.isAuthValid(project, expected)) {
      throw new Error('This creation workflow belongs to a previous session.');
    }
  }
}
