// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { FileTemplate } from '../../workspace/workspaceApi.js';
import { type CreationFlow, defaultNameProblem } from '../creationFlow.js';

/** One creation flow for each template advertised by the platform. */
export function templateFlows(templates: readonly FileTemplate[]): CreationFlow[] {
  return templates.map((template) => ({
    id: `template${template.extension}`,
    label: template.label,
    fields: [],
    initialName: '',
    nameProblem: defaultNameProblem,
    toRequest(dir: string, name: string) {
      return {
        kind: 'fromTemplate',
        dir,
        name,
        extension: template.extension,
      };
    },
  }));
}
