// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { Writable } from 'node:stream';
import {
  type AuthSessionContext,
  type PlatformHttpClient,
  type PlatformOrigin,
  PlatformProtocolHeader,
  type PlatformSessionFence,
  encodePath,
  encodeQueryValue,
  expectArray,
  expectFiniteNumber,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
  expectString,
} from '../platform/index.js';
import type { OperateOutcome, OperateResponse, OperatedArtifact } from './operateRequest.js';

export type TaskType = 'standard' | 'timed_5min' | 'timed_30min' | 'timed_1hour' | 'infinite';

export const TASK_TYPES: ReadonlyArray<{ readonly value: TaskType; readonly label: string }> = [
  { value: 'standard', label: 'Standard run' },
  { value: 'timed_5min', label: 'Timed: 5 minutes' },
  { value: 'timed_30min', label: 'Timed: 30 minutes' },
  { value: 'timed_1hour', label: 'Timed: 1 hour' },
  { value: 'infinite', label: 'Continuous until stopped' },
];

const GENERATION_ROUTING_KEYS = [
  'datamimic.standard',
  'datamimic.infinite',
  'datamimic.timed_5min',
  'datamimic.timed_30min',
  'datamimic.timed_1hour',
  'datamimic.timed_4hour',
  'datamimic.timed_8hour',
  'datamimic.timed_24hour',
] as const;

export type TaskStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'RETRY'
  | 'FINALIZING'
  | 'SUCCESS'
  | 'SUCCESS_WITH_WARNING'
  | 'WORKER_FAILURE'
  | 'DISPATCH_FAILURE'
  | 'FINALIZATION_FAILURE'
  | 'CANCELLED'
  | 'DELETED'
  | 'UNKNOWN';

const KNOWN_STATUSES = new Set<string>([
  'QUEUED',
  'RUNNING',
  'RETRY',
  'FINALIZING',
  'SUCCESS',
  'SUCCESS_WITH_WARNING',
  'WORKER_FAILURE',
  'DISPATCH_FAILURE',
  'FINALIZATION_FAILURE',
  'CANCELLED',
  'DELETED',
]);

const TERMINAL_STATUSES = new Set<TaskStatus>([
  'SUCCESS',
  'SUCCESS_WITH_WARNING',
  'WORKER_FAILURE',
  'DISPATCH_FAILURE',
  'FINALIZATION_FAILURE',
  'CANCELLED',
  'DELETED',
]);

const SUCCEEDED_STATUSES = new Set<TaskStatus>(['SUCCESS', 'SUCCESS_WITH_WARNING']);

export function isTerminalStatus(status: TaskStatus | null | undefined): boolean {
  return status !== null && status !== undefined && TERMINAL_STATUSES.has(status);
}

export function isSucceededStatus(status: TaskStatus | null | undefined): boolean {
  return status !== null && status !== undefined && SUCCEEDED_STATUSES.has(status);
}

export type TaskObservation =
  | { readonly kind: 'known'; readonly status: TaskStatus }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unknown' };

export const MAX_COMMENT_LENGTH = 500;
export const MAX_PREVIEW_ROWS = 500;
const MAX_ARTIFACT_PATH_SEGMENTS = 32;
const DISPATCH_WAIT_SECONDS = 30;
const HISTORY_PAGE_SIZE = 20;

export interface TaskComment {
  readonly text: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export const EMPTY_COMMENT: TaskComment = { text: null, updatedBy: null, updatedAt: null };

export interface DispatchResult {
  readonly taskId: string;
  readonly message: string | null;
}

export interface GenerationTask {
  readonly taskId: string;
  readonly status: TaskStatus | null;
  readonly name: string | null;
  readonly queuedAt: string | null;
  readonly comment: TaskComment;
}

export interface GenerationTaskPage {
  readonly tasks: readonly GenerationTask[];
  readonly page: number;
  readonly totalPages: number;
}

export interface TaskArtifact {
  readonly path: string;
  readonly size: string | null;
}

export interface TaskLog {
  readonly content: string;
  readonly completed: boolean;
}

export type PreviewContent =
  | {
      readonly kind: 'table';
      readonly name: string;
      readonly columns: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | {
      readonly kind: 'text';
      readonly name: string;
      readonly text: string;
    };

type RawPreviewRecord =
  | {
      extension: 'csv';
      name: string;
      code: {
        rowData: Array<Record<string, unknown>>;
        columns: Array<{ name: string; selector: string }>;
      };
    }
  | {
      extension: 'json';
      name: string;
      code: Array<Record<string, unknown>>;
    }
  | {
      extension: 'xml';
      name: string;
      code: string;
    };

interface RawArtifactMetadata {
  path?: string | null;
  url?: string | null;
  size?: string | null;
}

function decodeObservation(value: unknown): TaskObservation {
  if (typeof value === 'string' && KNOWN_STATUSES.has(value)) {
    return { kind: 'known', status: value as TaskStatus };
  }
  return { kind: 'unknown' };
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

export function previewRecordToContent(record: RawPreviewRecord): PreviewContent {
  switch (record.extension) {
    case 'csv': {
      const cols = record.code.columns;
      return {
        kind: 'table',
        name: record.name,
        columns: cols.map((c) => c.name),
        rows: record.code.rowData.slice(0, MAX_PREVIEW_ROWS).map((row) => cols.map((c) => cellText(row[c.selector]))),
      };
    }
    case 'json': {
      const limited = record.code.slice(0, MAX_PREVIEW_ROWS);
      const colSet = new Set<string>();
      let flat = true;
      for (const row of record.code) {
        for (const [k, v] of Object.entries(row)) {
          colSet.add(k);
          if (v !== null && typeof v === 'object') {
            flat = false;
          }
        }
      }
      if (flat) {
        const columns = Array.from(colSet);
        return {
          kind: 'table',
          name: record.name,
          columns,
          rows: limited.map((row) => columns.map((col) => cellText(row[col]))),
        };
      }
      return {
        kind: 'text',
        name: record.name,
        text: JSON.stringify(limited, null, 2),
      };
    }
    case 'xml':
      return { kind: 'text', name: record.name, text: record.code };
  }
}

/**
 * Validates that [artifactPath] is a safe relative path (at most 32 segments, no empty/`.``/..`,
 * no backslash, and no control characters).
 */
export function isValidArtifactPath(artifactPath: string): boolean {
  const segments = artifactPath.split('/');
  if (segments.length === 0 || segments.length > MAX_ARTIFACT_PATH_SEGMENTS) {
    return false;
  }
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    return false;
  }
  for (let i = 0; i < artifactPath.length; i++) {
    const ch = artifactPath[i];
    const code = artifactPath.charCodeAt(i);
    if (ch === '\\' || code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  return true;
}

function pathFromUrl(url: string | null | undefined, projectId: string, taskId: string): string | null {
  if (!url) {
    return null;
  }
  const prefix = `/api/v2/projects/${projectId}/tasks/${taskId}/artifacts/`;
  const suffix = '/download';
  if (!url.startsWith(prefix) || !url.endsWith(suffix)) {
    return null;
  }
  return url.slice(prefix.length, url.length - suffix.length);
}

function toArtifact(metadata: RawArtifactMetadata, projectId: string, taskId: string): TaskArtifact {
  const candidate = metadata.path ?? pathFromUrl(metadata.url, projectId, taskId);
  if (!candidate || !isValidArtifactPath(candidate)) {
    throw new Error('The platform returned invalid artifact metadata.');
  }
  return { path: candidate, size: metadata.size ?? null };
}

function decodePreviewRecord(raw: unknown): RawPreviewRecord {
  const obj = expectRecord(raw, 'preview record');
  const extension = expectString(obj.extension, 'preview record extension');
  const name = expectNonEmptyString(obj.name, 'preview record name');
  if (extension === 'xml') {
    return { extension: 'xml', name, code: expectString(obj.code, 'XML preview code') };
  }
  if (extension === 'json') {
    const arr = expectArray(obj.code, 'JSON preview code').map((item) => expectRecord(item, 'JSON preview row'));
    return { extension: 'json', name, code: arr };
  }
  if (extension === 'csv') {
    const code = expectRecord(obj.code, 'CSV preview code');
    const columns = expectArray(code.columns, 'CSV preview columns').map((c) => {
      const col = expectRecord(c, 'CSV preview column');
      return {
        name: expectString(col.name, 'CSV column name'),
        selector: expectString(col.selector, 'CSV column selector'),
      };
    });
    const rowData = expectArray(code.rowData, 'CSV preview rowData').map((r) => expectRecord(r, 'CSV preview row'));
    return { extension: 'csv', name, code: { columns, rowData } };
  }
  throw new Error(`Invalid preview record extension: ${extension}`);
}

function decodeOperateResponse(raw: unknown): OperateResponse {
  const obj = expectRecord(raw, 'Operate response');
  const taskId = expectNonEmptyString(obj.task_id, 'Operate response task_id');
  const operateId = expectNonEmptyString(obj.operate_id, 'Operate response operate_id');
  const rawArtifacts = expectArray(obj.artifacts, 'Operate response artifacts');
  const artifacts: OperatedArtifact[] = rawArtifacts.map((item) => {
    const rec = expectRecord(item, 'Operate artifact item');
    const id = expectString(rec.id, 'Operate artifact id');
    const content = expectString(rec.content, 'Operate artifact content');
    const mediaType = expectString(rec.media_type, 'Operate artifact media_type');
    let outcomes: OperateOutcome[] | undefined;
    if (rec.outcomes !== undefined) {
      const rawOutcomes = expectArray(rec.outcomes, 'Operate artifact outcomes');
      outcomes = rawOutcomes.map((o) => {
        const out = expectRecord(o, 'Operate outcome');
        const operationIndex = expectFiniteNumber(out.operation_index, 'Operate outcome operation_index');
        const command = expectString(out.command, 'Operate outcome command');
        const status = expectString(out.status, 'Operate outcome status');
        const outcomePath = expectOptionalNullableString(out.path, 'Operate outcome path');
        return {
          operation_index: operationIndex,
          command,
          status,
          ...(outcomePath !== undefined ? { path: outcomePath } : {}),
        };
      });
    }
    return {
      id,
      content,
      media_type: mediaType,
      ...(outcomes !== undefined ? { outcomes } : {}),
    };
  });
  return { task_id: taskId, operate_id: operateId, artifacts };
}

export class GenerationApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  boundTo(origin: PlatformOrigin): GenerationApi {
    return new GenerationApi(this.#http.boundTo(origin));
  }

  /** Limited to the sign-in of [auth]: requests fail after sign-out, expiry, or a new sign-in. */
  forContext(auth: AuthSessionContext): GenerationApi {
    return new GenerationApi(this.#http.forContext(auth));
  }

  async dispatch(projectId: string, taskType: TaskType): Promise<DispatchResult> {
    const raw = await this.#http.postJson<unknown>(`${this.base(projectId)}/generate`, {
      timeout: DISPATCH_WAIT_SECONDS,
      task_type: taskType,
    });
    const response = expectRecord(raw, 'generate response');
    const returncode = expectFiniteNumber(response.returncode, 'generate returncode');
    if (returncode !== 0 && returncode !== 1 && returncode !== 3) {
      throw new Error(`The platform returned an unknown generation result ${returncode}.`);
    }
    const taskId = expectNonEmptyString(response.task_id, 'generate task_id');
    const message = expectOptionalNullableString(response.message, 'generate message') ?? null;
    return { taskId, message };
  }

  async observe(projectId: string, taskId: string): Promise<TaskObservation> {
    const raw = await this.#http.postJson<unknown>(`${this.base(projectId)}/tasks/search`, {
      filters: { task_id: taskId },
      pagination: { page: 1, per_page: 1 },
    });
    const response = expectRecord(raw, 'task search response');
    const data = expectArray(response.data, 'task search data');
    for (const item of data) {
      const row = expectRecord(item, 'task search row');
      if (row.task_id === taskId) {
        if (row.status === null || row.status === undefined) {
          return { kind: 'unavailable' };
        }
        return decodeObservation(row.status);
      }
    }
    return { kind: 'unavailable' };
  }

  async history(projectId: string, page: number): Promise<GenerationTaskPage> {
    const raw = await this.#http.postJson<unknown>(`${this.base(projectId)}/tasks/search`, {
      filters: { routing_keys: [...GENERATION_ROUTING_KEYS] },
      pagination: { page, per_page: HISTORY_PAGE_SIZE },
      sorting: { sort_by: 'id', sort_order: 'desc' },
    });
    const response = expectRecord(raw, 'task history response');
    const data = expectArray(response.data, 'task history data');
    const meta = expectRecord(response.meta, 'task history meta');
    const pagination = expectRecord(meta.pagination, 'task history pagination');
    const currentPage = expectFiniteNumber(pagination.current_page, 'task history current_page');
    const totalPages = expectFiniteNumber(pagination.total_pages, 'task history total_pages');

    const tasks: GenerationTask[] = data.map((item) => {
      const row = expectRecord(item, 'task history row');
      const taskId = expectNonEmptyString(row.task_id, 'task history task_id');
      let status: TaskStatus | null = null;
      if (row.status !== null && row.status !== undefined) {
        const obs = decodeObservation(row.status);
        status = obs.kind === 'known' ? obs.status : 'UNKNOWN';
      }
      return {
        taskId,
        status,
        name: expectOptionalNullableString(row.name, 'task history name') ?? null,
        queuedAt: expectOptionalNullableString(row.date_queued, 'task history date_queued') ?? null,
        comment: {
          text: expectOptionalNullableString(row.comment, 'task history comment') ?? null,
          updatedBy: expectOptionalNullableString(row.comment_updated_by, 'task history comment_updated_by') ?? null,
          updatedAt: expectOptionalNullableString(row.comment_updated_at, 'task history comment_updated_at') ?? null,
        },
      };
    });
    return {
      tasks,
      page: currentPage,
      totalPages,
    };
  }

  async updateComment(projectId: string, taskId: string, comment: string): Promise<TaskComment> {
    const response = await this.#http.send(
      'PUT',
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/comment`,
      { kind: 'json', text: JSON.stringify({ comment: comment.trim() }) },
    );
    let raw: unknown;
    try {
      raw = JSON.parse(response.body);
    } catch {
      throw new Error('Invalid task comment response: expected JSON.');
    }
    const parsed = expectRecord(raw, 'task comment response');
    return {
      text: expectOptionalNullableString(parsed.comment, 'task comment') ?? null,
      updatedBy: expectOptionalNullableString(parsed.comment_updated_by, 'task comment_updated_by') ?? null,
      updatedAt: expectOptionalNullableString(parsed.comment_updated_at, 'task comment_updated_at') ?? null,
    };
  }

  async logs(projectId: string, taskId: string): Promise<TaskLog> {
    const response = await this.#http.send(
      'GET',
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/logs?encode=false`,
    );
    return {
      content: response.body,
      completed: response.header(PlatformProtocolHeader.LOG_COMPLETED)?.toLowerCase() === 'true',
    };
  }

  async stop(taskId: string): Promise<void> {
    await this.#http.send('POST', `/api/v2/tasks/${encodeQueryValue(taskId)}/cancel`);
  }

  async previews(projectId: string, taskId: string): Promise<PreviewContent[]> {
    const raw = await this.#http.getJson<unknown>(
      `${this.base(projectId)}/task/${encodeQueryValue(taskId)}/preview`,
    );
    const response = expectRecord(raw, 'task preview response');
    const records = expectArray(response.preview, 'task preview list');
    return records.map((item) => previewRecordToContent(decodePreviewRecord(item)));
  }

  async artifacts(projectId: string, taskId: string): Promise<TaskArtifact[]> {
    const raw = await this.#http.getJson<unknown>(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/metadata`,
    );
    const response = expectRecord(raw, 'artifact metadata response');
    const items = expectArray(response.artifacts, 'artifact metadata list');
    return items.map((item) => {
      const rec = expectRecord(item, 'artifact metadata item');
      const metadata: RawArtifactMetadata = {
        path: expectOptionalNullableString(rec.path, 'artifact path'),
        url: expectOptionalNullableString(rec.url, 'artifact url'),
        size: expectOptionalNullableString(rec.size, 'artifact size'),
      };
      return toArtifact(metadata, projectId, taskId);
    });
  }

  async operate(projectId: string, taskId: string, body: string): Promise<OperateResponse> {
    const raw = await this.#http.postJson<unknown>(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/operate`,
      body,
    );
    return decodeOperateResponse(raw);
  }

  async downloadArtifact(
    projectId: string,
    taskId: string,
    artifactPath: string,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    if (!isValidArtifactPath(artifactPath)) {
      throw new Error('The platform returned an invalid artifact path.');
    }
    return this.#http.getTo(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/${encodePath(artifactPath)}/download`,
      output,
      keepGoing,
    );
  }

  async downloadArtifacts(
    projectId: string,
    taskId: string,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    return this.#http.getTo(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/download`,
      output,
      keepGoing,
    );
  }

  private base(projectId: string): string {
    return `/api/v2/projects/${encodeQueryValue(projectId)}`;
  }
}
