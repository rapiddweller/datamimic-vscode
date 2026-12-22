// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import {
  type AuthSessionContext,
  type ProjectRef,
  isAuthContextValid,
  projectRefsEqual,
} from '../platform/index.js';
import type { FileTemplate, WorkspaceCreationPort, WorkspaceSyncPort } from '../workspace/index.js';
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

const PREPARED_TOKEN_GUARD = Symbol('PreparedCreationGuard');

/**
 * Opaque single-use token for a validated creation request bound to one project and session.
 * Cannot be forged or mutated outside `CreationService`, keeping `CreationRequest` private to `creation`.
 */
export class PreparedCreation {
  readonly #project: ProjectRef;

  constructor(guard: symbol, project: ProjectRef) {
    if (guard !== PREPARED_TOKEN_GUARD) {
      throw new Error('PreparedCreation can only be issued by CreationService.prepare().');
    }
    this.#project = project;
    Object.freeze(this);
  }

  get project(): ProjectRef {
    return this.#project;
  }
}

interface PreparedPayload {
  readonly project: ProjectRef;
  readonly auth: AuthSessionContext;
  readonly request: CreationRequest;
}

export interface CreateCreationServiceOptions {
  readonly creationPort: WorkspaceCreationPort;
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
  | { readonly kind: 'ready'; readonly prepared: PreparedCreation; readonly existingTargets: readonly string[] }
  | { readonly kind: 'invalid'; readonly error: string }
  | { readonly kind: 'staleContext'; readonly reason: string };

export interface ExecuteCreationOptions {
  readonly prepared: PreparedCreation;
  readonly workspace: WorkspaceSyncPort;
  readonly auth: AuthSessionContext;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
}

export type ExecuteCreationResult =
  | { readonly kind: 'created'; readonly paths: readonly string[]; readonly files: readonly CreatedFile[] }
  | { readonly kind: 'stillRunning'; readonly taskId: string }
  | { readonly kind: 'staleContext'; readonly reason: string };

export function createCreationService(options: CreateCreationServiceOptions): CreationService {
  return new CreationService(options);
}

/**
 * Typed Creation module facade owning template loading, submission validation, embedded file encoding,
 * existing-target checks, platform creation, and post-create sync pull.
 * Binds prepare and execute strictly to the original [ProjectRef] and [AuthSessionContext].
 */
export class CreationService {
  readonly #creationPort: WorkspaceCreationPort;
  readonly #currentAuthContext: () => AuthSessionContext | null;
  readonly #preparedPayloads = new WeakMap<PreparedCreation, PreparedPayload>();

  constructor(options: CreateCreationServiceOptions) {
    this.#creationPort = options.creationPort;
    this.#currentAuthContext = options.currentAuthContext;
  }

  async loadTemplates(project: ProjectRef, auth: AuthSessionContext): Promise<FileTemplate[]> {
    this.#assertAuthCurrent(project, auth);
    const templates = await this.#creationPort.forContext(auth).listTemplates(project.projectId);
    this.#assertAuthCurrent(project, auth);
    return templates;
  }

  async prepare(input: PrepareCreationOptions): Promise<PrepareCreationResult> {
    if (!this.#isAuthValid(input.project, input.auth)) {
      return Object.freeze({ kind: 'staleContext', reason: 'Session changed before preparing creation.' });
    }

    const validation = validateCreationSubmission(input.flows, input.dir, input.submission);
    if (!validation.ok) {
      return Object.freeze({ kind: 'invalid', error: validation.error });
    }

    let request: CreationRequest;
    try {
      const embeddedValues = withEmbeddedFiles(validation.flow.fields, validation.values);
      request = validation.flow.toRequest(input.dir, validation.name, embeddedValues);
    } catch (error) {
      return Object.freeze({ kind: 'invalid', error: error instanceof Error ? error.message : String(error) });
    }

    let existing: string[] = [];
    if (input.checkExisting) {
      existing = await existingTargets(request, this.#creationPort.forContext(input.auth), { projectId: input.project.projectId });
      if (!this.#isAuthValid(input.project, input.auth)) {
        return Object.freeze({ kind: 'staleContext', reason: 'Session changed while checking existing targets.' });
      }
    }

    const prepared = new PreparedCreation(PREPARED_TOKEN_GUARD, input.project);
    this.#preparedPayloads.set(prepared, {
      project: input.project,
      auth: input.auth,
      request,
    });

    return Object.freeze({
      kind: 'ready',
      prepared,
      existingTargets: Object.freeze([...existing]),
    });
  }

  async execute(input: ExecuteCreationOptions): Promise<ExecuteCreationResult> {
    const payload = this.#preparedPayloads.get(input.prepared);
    if (!payload) {
      throw new Error('PreparedCreation token is already used or was not issued by this CreationService.');
    }
    // Consume before the first await, so a repeated or concurrent call cannot create the files twice.
    this.#preparedPayloads.delete(input.prepared);
    if (!projectRefsEqual(payload.project, input.workspace.project)) {
      return Object.freeze({
        kind: 'staleContext',
        reason: 'Workspace project changed since preparing creation.',
      });
    }
    if (payload.auth.epoch !== input.auth.epoch || !this.#isAuthValid(input.workspace.project, input.auth)) {
      return Object.freeze({ kind: 'staleContext', reason: 'Session changed before executing creation.' });
    }

    // Every request of this creation, including upload polls, uses the prepared sign-in.
    const port = this.#creationPort.forContext(input.auth);
    let platformResult;
    try {
      platformResult = await createOnPlatform(payload.request, port, input.workspace, {
        signal: input.signal,
        pollIntervalMs: input.pollIntervalMs,
        deadlineMs: input.deadlineMs,
      });
    } catch (error) {
      if (!this.#isAuthValid(input.workspace.project, input.auth)) {
        return Object.freeze({ kind: 'staleContext', reason: 'Session changed while creating on the platform.' });
      }
      throw error;
    }

    // Detached on purpose: the platform finishes the upload and live updates sync the files.
    if (platformResult.kind === 'stillRunning') {
      return Object.freeze(platformResult);
    }

    if (!this.#isAuthValid(input.workspace.project, input.auth)) {
      return Object.freeze({ kind: 'staleContext', reason: 'Session changed before syncing the created files.' });
    }

    const files = await pullCreated(platformResult.paths, input.workspace);
    return Object.freeze({
      kind: 'created',
      paths: Object.freeze([...platformResult.paths]),
      files: Object.freeze(files),
    });
  }

  #isAuthValid(project: ProjectRef, expected: AuthSessionContext): boolean {
    return isAuthContextValid(expected, this.#currentAuthContext(), project);
  }

  #assertAuthCurrent(project: ProjectRef, expected: AuthSessionContext): void {
    if (!this.#isAuthValid(project, expected)) {
      throw new Error('This creation workflow belongs to a previous session.');
    }
  }
}
