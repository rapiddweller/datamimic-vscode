// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { parseProjectId } from './identity.js';
import {
  expectArray,
  expectFiniteNumber,
  expectNonEmptyString,
  expectRecord,
  expectString,
} from './jsonDecode.js';
import type { PlatformHttpClient } from './platformHttp.js';

export interface PlatformProject {
  readonly id: string;
  readonly name: string;
}

export class ProjectsApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  /** Lists all projects visible to the signed-in user, most recently updated first. */
  async list(): Promise<PlatformProject[]> {
    const projects: PlatformProject[] = [];
    let page = 1;
    while (true) {
      const raw = await this.#http.postJson<unknown>('/api/v2/projects/search', {
        filters: {},
        pagination: { page, per_page: 1000 },
        sorting: { sort_by: 'tc_update', sort_order: 'desc' },
      });
      const response = expectRecord(raw, 'project search response');
      const items = expectArray(response.data, 'project search data');
      for (const item of items) {
        const row = expectRecord(item, 'project item');
        const id = parseProjectId(expectNonEmptyString(row.identifier, 'project.identifier'));
        const name = expectString(row.name, 'project.name');
        projects.push(Object.freeze({ id, name }));
      }
      const meta = expectRecord(response.meta, 'project search meta');
      const pagination = expectRecord(meta.pagination, 'project search pagination');
      const rawNext = pagination.next_page_num;
      if (rawNext === undefined || rawNext === null) {
        return projects;
      }
      const next = expectFiniteNumber(rawNext, 'project search next_page_num');
      if (!Number.isInteger(next) || next <= page) {
        throw new Error(`Project search returned invalid pagination (page ${page} -> ${next}).`);
      }
      page = next;
    }
  }
}
