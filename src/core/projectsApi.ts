// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { PlatformHttp } from './platformHttp.js';

export interface PlatformProject {
  readonly id: string;
  readonly name: string;
}

interface RawPlatformProject {
  identifier: string;
  name: string;
}

interface ProjectSearchResponse {
  data: RawPlatformProject[];
  meta: {
    pagination: {
      next_page_num?: number | null;
    };
  };
}

export class ProjectsApi {
  constructor(private readonly http: PlatformHttp) {}

  /** Lists all projects visible to the signed-in user, most recently updated first. */
  async list(): Promise<PlatformProject[]> {
    const projects: PlatformProject[] = [];
    let page = 1;
    while (true) {
      const response = await this.http.postJson<ProjectSearchResponse>('/api/v2/projects/search', {
        filters: {},
        pagination: { page, per_page: 1000 },
        sorting: { sort_by: 'tc_update', sort_order: 'desc' },
      });
      for (const item of response.data) {
        projects.push({ id: item.identifier, name: item.name });
      }
      const next = response.meta?.pagination?.next_page_num ?? null;
      if (next === null) {
        return projects;
      }
      if (next <= page) {
        throw new Error(`Project search returned invalid pagination (page ${page} -> ${next}).`);
      }
      page = next;
    }
  }
}
