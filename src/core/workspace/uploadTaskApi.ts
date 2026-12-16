// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { type PlatformHttpClient, encodeQueryValue } from '../platform/index.js';

/** Wire value for the `file_type` multipart field of the upload task API. */
export enum UploadFileType {
  JSON_MODEL = 'json_generate_model',
  JSON_TEMPLATE = 'json_generate_template',
  XML_MODEL = 'xml_generate_model',
  XML_TEMPLATE = 'xml_generate_template',
  CSV_MODEL = 'csv_generate_model',
  GWA_MIGRATION = 'gwa_migration',
  AMA_MIGRATION = 'ama_migration',
}

export type UploadStatus =
  | { readonly kind: 'running' }
  | { readonly kind: 'succeeded'; readonly paths: readonly string[] }
  | { readonly kind: 'failed'; readonly message: string };

interface UploadEnvelope {
  returncode: number;
  message?: string | null;
  task_id?: string | null;
  data?: {
    file_uris?: string[];
    error?: string | null;
  } | null;
}

const SUCCEEDED = 0;
const FAILED = 1;
const RUNNING = 3;

/** Starts and polls background upload tasks that generate DATAMIMIC models or migrate GWA/AMA files. */
export class UploadTaskApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  async start(
    projectId: string,
    type: UploadFileType,
    dir: string,
    sourceName: string,
    bytes: Uint8Array,
    customFields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.#http.send(
      'POST',
      this.base(projectId),
      {
        kind: 'multipart',
        fileName: sourceName,
        bytes,
        fields: {
          file_type: type,
          file_dir: dir,
          custom_fields: JSON.stringify(customFields),
        },
      },
      {},
      signal,
    );
    const envelope = JSON.parse(response.body) as UploadEnvelope;
    if (!envelope.task_id) {
      throw new Error('The platform did not return a task id.');
    }
    return envelope.task_id;
  }

  async status(projectId: string, taskId: string, signal?: AbortSignal): Promise<UploadStatus> {
    const envelope = await this.#http.getJson<UploadEnvelope>(
      `${this.base(projectId)}/${encodeQueryValue(taskId)}`,
      signal,
    );
    switch (envelope.returncode) {
      case RUNNING:
        return { kind: 'running' };
      case SUCCEEDED:
        return { kind: 'succeeded', paths: envelope.data?.file_uris ?? [] };
      case FAILED: {
        const message =
          [envelope.data?.error, envelope.message].find((part) => part && part.trim().length > 0) ??
          'The platform gave no reason.';
        return { kind: 'failed', message };
      }
      default:
        throw new Error(`The platform returned an unknown upload result ${envelope.returncode}.`);
    }
  }

  private base(projectId: string): string {
    return `/api/v2/projects/${encodeQueryValue(projectId)}/workspace/tasks/upload`;
  }
}
