// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import {
  type PlatformHttpClient,
  PlatformProtocolHeader,
  encodeQueryValue,
} from '../platform/index.js';
import type { DocumentRef } from './workspaceApi.js';

/** A fenced edit lease; generation accompanies every change and renewal of the file. */
export interface LockGrant {
  readonly generation: string;
  readonly leaseTtlSeconds: number;
  readonly renewAfterSeconds: number;
}

interface LockMutationResponse {
  generation?: string | null;
  lease_ttl_seconds?: number | null;
  renew_after_seconds?: number | null;
}

type LockOperation = 'acquire' | 'heartbeat' | 'release' | 'takeover';

function parseGrant(response: LockMutationResponse): LockGrant {
  if (!response.generation) {
    throw new Error('The platform granted a lock without a generation.');
  }
  if (response.lease_ttl_seconds === null || response.lease_ttl_seconds === undefined) {
    throw new Error('The platform granted a lock without a lease.');
  }
  if (response.renew_after_seconds === null || response.renew_after_seconds === undefined) {
    throw new Error('The platform granted a lock without a renewal interval.');
  }
  if (response.renew_after_seconds < 1 || response.renew_after_seconds >= response.lease_ttl_seconds) {
    throw new Error('The platform granted an unusable lock lease.');
  }
  return {
    generation: response.generation,
    leaseTtlSeconds: response.lease_ttl_seconds,
    renewAfterSeconds: response.renew_after_seconds,
  };
}

export class LocksApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  async acquire(ref: DocumentRef): Promise<LockGrant> {
    const response = await this.mutate(ref, 'acquire', { path: ref.path });
    return parseGrant(response);
  }

  async heartbeat(ref: DocumentRef, generation: string): Promise<LockGrant> {
    const response = await this.mutate(ref, 'heartbeat', { path: ref.path }, generation);
    return parseGrant(response);
  }

  async release(ref: DocumentRef, generation: string): Promise<void> {
    await this.mutate(ref, 'release', { path: ref.path }, generation);
  }

  /** Overrides a foreign lock after the user confirms the other editor's unsaved work can be lost. */
  async takeover(ref: DocumentRef, expectedGeneration: string): Promise<LockGrant> {
    const response = await this.mutate(ref, 'takeover', {
      path: ref.path,
      expected_generation: expectedGeneration,
    });
    return parseGrant(response);
  }

  private async mutate(
    ref: DocumentRef,
    operation: LockOperation,
    body: Record<string, string>,
    generation?: string,
  ): Promise<LockMutationResponse> {
    const headers = generation ? { [PlatformProtocolHeader.LOCK_GENERATION]: generation } : {};
    const response = await this.#http.send(
      'POST',
      `/api/v2/projects/${encodeQueryValue(ref.projectId)}/workspace/locks/${operation}`,
      { kind: 'json', text: JSON.stringify(body) },
      headers,
    );
    return JSON.parse(response.body) as LockMutationResponse;
  }
}
