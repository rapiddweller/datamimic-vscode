// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { UploadFileType } from '../../workspace/uploadTaskApi.js';
import type { CreationFlow, Field, TextField } from '../creationFlow.js';
import { type CreationRequest, projectPath } from '../street/creationRequest.js';
import { uploadNameProblem } from './modelFlows.js';

const GWA_FIELDS: readonly TextField[] = [
  { kind: 'text', id: 'schemaVersion', label: 'Schema version', required: true, hint: 'Schema version used during migration' },
  { kind: 'text', id: 'sheetName', label: 'Sheet name', advanced: true, hint: 'Sheet with the test cases' },
  { kind: 'text', id: 'idColumn', label: 'ID column', advanced: true, hint: 'Column with the test case identifiers' },
  { kind: 'text', id: 'templateColumn', label: 'Template column', advanced: true, hint: 'Column with the template file names' },
  { kind: 'text', id: 'operationColumnPrefix', label: 'Operation column prefix', advanced: true, hint: 'Prefix of the operation columns' },
  { kind: 'text', id: 'templatePrefix', label: 'Template prefix', advanced: true, hint: 'Prefix of the generated template file names' },
  { kind: 'text', id: 'templateSuffix', label: 'Template suffix', advanced: true, hint: 'Suffix before the extension' },
  { kind: 'text', id: 'templateDirectory', label: 'Template directory', advanced: true, hint: 'Folder of the template files' },
];

const INI_CONTENT = 'iniContentB64';
const TEMPLATE_DIRECTORY = 'templateDirectory';
const AMA_TEMPLATE_FOLDER = 'template';

const AMA_FIELDS: readonly Field[] = [
  { kind: 'file', id: INI_CONTENT, label: 'INI file', extensions: ['ini'] },
  { kind: 'text', id: TEMPLATE_DIRECTORY, label: 'Template folder', default: AMA_TEMPLATE_FOLDER },
];

function putTrimmed(target: Record<string, string>, key: string, value: string | undefined): void {
  const trimmed = value?.trim();
  if (trimmed) {
    target[key] = trimmed;
  }
}

function gwaConfig(values: Record<string, string>): Record<string, unknown> {
  const config: Record<string, string> = {};
  for (const field of GWA_FIELDS) {
    putTrimmed(config, field.id, values[field.id]);
  }
  return { gwaConfig: config };
}

function amaConfig(values: Record<string, string>): Record<string, unknown> {
  const config: Record<string, string> = {};
  putTrimmed(config, INI_CONTENT, values[INI_CONTENT]);
  putTrimmed(config, TEMPLATE_DIRECTORY, values[TEMPLATE_DIRECTORY]);
  return { amaConfig: config };
}

function amaFolders(dir: string, values: Record<string, string>): string[] {
  const folder = values[TEMPLATE_DIRECTORY]?.trim();
  return folder ? [projectPath(dir, folder)] : [];
}

/** Returns flows that migrate GWA (.xlsm) or AMA (.ama) files. */
export function migrationFlows(source: string): CreationFlow[] {
  const fileName = source.split(/[/\\]/).pop() ?? source;
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';

  switch (ext) {
    case 'xlsm':
      return [
        createMigrationFlow(
          'GWA migration',
          UploadFileType.GWA_MIGRATION,
          GWA_FIELDS,
          source,
          stem,
          '.opctl.csv',
          gwaConfig,
        ),
      ];
    case 'ama':
      return [
        createMigrationFlow(
          'AMA migration',
          UploadFileType.AMA_MIGRATION,
          AMA_FIELDS,
          source,
          stem,
          '.xml',
          amaConfig,
          amaFolders,
        ),
      ];
    default:
      return [];
  }
}

function createMigrationFlow(
  label: string,
  type: UploadFileType,
  fields: readonly Field[],
  source: string,
  stem: string,
  extension: string,
  buildConfig: (values: Record<string, string>) => Record<string, unknown>,
  buildFolders: (dir: string, values: Record<string, string>) => string[] = () => [],
): CreationFlow {
  return {
    id: `migration.${type}`,
    label,
    fields,
    initialName: stem,
    nameProblem: uploadNameProblem,
    toRequest(dir: string, name: string, values: Record<string, string> = {}): CreationRequest {
      return {
        kind: 'fromUpload',
        dir,
        name,
        source,
        type,
        customFields: { file_name: name, ...buildConfig(values) },
        targets: [projectPath(dir, `${name}${extension}`)],
        folders: buildFolders(dir, values),
      };
    },
  };
}
