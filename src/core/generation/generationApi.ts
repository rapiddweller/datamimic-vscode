// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { Writable } from 'node:stream';
import {
  PlatformHeader,
  type PlatformHttp,
  type PlatformOrigin,
  type PlatformSessionFence,
  encodePath,
  encodeQueryValue,
} from '../platformHttp.js';
import type { OperateResponse } from './operateRequest.js';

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

interface RawGenerateResponse {
  returncode: number;
  message?: string | null;
  task_id: string;
}

interface RawTaskSearchResponse {
  data: Array<{ task_id: string; status?: unknown }>;
}

interface RawTaskHistoryResponse {
  data: Array<{
    task_id: string;
    status?: unknown;
    name?: string | null;
    date_queued?: string | null;
    comment?: string | null;
    comment_updated_by?: string | null;
    comment_updated_at?: string | null;
  }>;
  meta: {
    pagination: {
      current_page: number;
      total_pages: number;
    };
  };
}

interface RawTaskCommentResponse {
  comment?: string | null;
  comment_updated_by?: string | null;
  comment_updated_at?: string | null;
}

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

interface RawPreviewResponse {
  preview: RawPreviewRecord[];
}

interface RawArtifactMetadata {
  path?: string | null;
  url?: string | null;
  size?: string | null;
}

interface RawArtifactMetadataResponse {
  artifacts: RawArtifactMetadata[];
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

export class GenerationApi {
  constructor(private readonly http: PlatformHttp) {}

  boundTo(origin: PlatformOrigin): GenerationApi {
    return new GenerationApi(this.http.boundTo(origin));
  }

  async dispatch(projectId: string, taskType: TaskType): Promise<DispatchResult> {
    const response = await this.http.postJson<RawGenerateResponse>(`${this.base(projectId)}/generate`, {
      timeout: DISPATCH_WAIT_SECONDS,
      task_type: taskType,
    });
    if (response.returncode !== 0 && response.returncode !== 1 && response.returncode !== 3) {
      throw new Error(`The platform returned an unknown generation result ${response.returncode}.`);
    }
    return { taskId: response.task_id, message: response.message ?? null };
  }

  async observe(projectId: string, taskId: string): Promise<TaskObservation> {
    const response = await this.http.postJson<RawTaskSearchResponse>(`${this.base(projectId)}/tasks/search`, {
      filters: { task_id: taskId },
      pagination: { page: 1, per_page: 1 },
    });
    const row = response.data.find((item) => item.task_id === taskId);
    if (!row || row.status === null || row.status === undefined) {
      return { kind: 'unavailable' };
    }
    return decodeObservation(row.status);
  }

  async history(projectId: string, page: number): Promise<GenerationTaskPage> {
    const response = await this.http.postJson<RawTaskHistoryResponse>(`${this.base(projectId)}/tasks/search`, {
      filters: { routing_keys: [...GENERATION_ROUTING_KEYS] },
      pagination: { page, per_page: HISTORY_PAGE_SIZE },
      sorting: { sort_by: 'id', sort_order: 'desc' },
    });
    const tasks: GenerationTask[] = response.data.map((row) => {
      let status: TaskStatus | null = null;
      if (row.status !== null && row.status !== undefined) {
        const obs = decodeObservation(row.status);
        status = obs.kind === 'known' ? obs.status : 'UNKNOWN';
      }
      return {
        taskId: row.task_id,
        status,
        name: row.name ?? null,
        queuedAt: row.date_queued ?? null,
        comment: {
          text: row.comment ?? null,
          updatedBy: row.comment_updated_by ?? null,
          updatedAt: row.comment_updated_at ?? null,
        },
      };
    });
    return {
      tasks,
      page: response.meta.pagination.current_page,
      totalPages: response.meta.pagination.total_pages,
    };
  }

  async updateComment(projectId: string, taskId: string, comment: string): Promise<TaskComment> {
    const response = await this.http.send(
      'PUT',
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/comment`,
      { kind: 'json', text: JSON.stringify({ comment: comment.trim() }) },
    );
    const parsed = JSON.parse(response.body) as RawTaskCommentResponse;
    return {
      text: parsed.comment ?? null,
      updatedBy: parsed.comment_updated_by ?? null,
      updatedAt: parsed.comment_updated_at ?? null,
    };
  }

  async logs(projectId: string, taskId: string): Promise<TaskLog> {
    const response = await this.http.send(
      'GET',
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/logs?encode=false`,
    );
    return {
      content: response.body,
      completed: response.header(PlatformHeader.LOG_COMPLETED)?.toLowerCase() === 'true',
    };
  }

  async stop(taskId: string): Promise<void> {
    await this.http.send('POST', `/api/v2/tasks/${encodeQueryValue(taskId)}/cancel`);
  }

  async previews(projectId: string, taskId: string): Promise<PreviewContent[]> {
    const response = await this.http.getJson<RawPreviewResponse>(
      `${this.base(projectId)}/task/${encodeQueryValue(taskId)}/preview`,
    );
    return response.preview.map(previewRecordToContent);
  }

  async artifacts(projectId: string, taskId: string): Promise<TaskArtifact[]> {
    const response = await this.http.getJson<RawArtifactMetadataResponse>(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/metadata`,
    );
    return response.artifacts.map((item) => toArtifact(item, projectId, taskId));
  }

  async operate(projectId: string, taskId: string, body: string): Promise<OperateResponse> {
    return this.http.postJson<OperateResponse>(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/operate`,
      body,
    );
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
    return this.http.getTo(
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
    return this.http.getTo(
      `${this.base(projectId)}/tasks/${encodeQueryValue(taskId)}/artifacts/download`,
      output,
      keepGoing,
    );
  }

  private base(projectId: string): string {
    return `/api/v2/projects/${encodeQueryValue(projectId)}`;
  }
}
