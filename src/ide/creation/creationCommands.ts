// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { migrationFlows } from '../../core/creation/container/migrationFlows.js';
import { modelFlows } from '../../core/creation/container/modelFlows.js';
import { templateFlows } from '../../core/creation/container/templateFlows.js';
import {
  type CreatedFile,
  type CreationFlow,
  type CreationService,
  UploadFailedError,
  sourceProblem,
} from '../../core/creation/index.js';
import {
  type AuthSessionContext,
  CancellationError,
  PlatformErrorCode,
  PlatformException,
} from '../../core/platform/index.js';
import type { ConnectedWorkspace } from '../../core/workspace/index.js';
import { showCreationPanel } from './truck/creationPanel.js';

export interface CreationUiHost {
  readonly creationService: CreationService;
  readonly activeWorkspace: ConnectedWorkspace | null;
  currentAuthContext(): AuthSessionContext | null;
}

const CSV_SAMPLE_BYTES = 8 * 1024;

function resolveTargetDir(workspace: ConnectedWorkspace, resource?: vscode.Uri): string {
  if (!resource || resource.scheme !== 'file') {
    return '';
  }
  const fsPath = path.resolve(resource.fsPath);
  if (fsPath === workspace.paths.root) {
    return '';
  }
  try {
    const stat = fs.statSync(fsPath);
    const dirPath = stat.isDirectory() ? fsPath : path.dirname(fsPath);
    if (dirPath === workspace.paths.root) {
      return '';
    }
    return workspace.paths.pathOf(dirPath) ?? '';
  } catch {
    return '';
  }
}

async function saveIfOpen(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === resolved && doc.isDirty) {
      await doc.save();
    }
  }
}

function readTextSample(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

async function openCreatedAndNotify(files: readonly CreatedFile[]): Promise<void> {
  const firstLocal = files.find((f) => f.local !== null)?.local;
  const missingLocal = files.filter((f) => f.local === null).map((f) => f.path);

  if (firstLocal) {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(firstLocal));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  if (missingLocal.length > 0) {
    void vscode.window.showInformationMessage(
      `Created on the platform, but not yet pulled locally: ${missingLocal.join(', ')}.`,
    );
  }
}

/** Composition root for "DATAMIMIC: New File from Template…". */
export async function newFileFromTemplateCommand(
  platform: CreationUiHost,
  resource?: vscode.Uri,
): Promise<void> {
  const workspace = platform.activeWorkspace;
  const auth = platform.currentAuthContext();
  if (!workspace || !auth) {
    void vscode.window.showWarningMessage('Open a synced DATAMIMIC project folder first.');
    return;
  }

  let flows: CreationFlow[];
  try {
    const templates = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Loading DATAMIMIC file templates…',
        cancellable: false,
      },
      () => platform.creationService.loadTemplates(workspace.project, auth),
    );
    flows = templateFlows(templates);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not load platform templates: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  if (flows.length === 0) {
    void vscode.window.showInformationMessage('The platform returned no file templates.');
    return;
  }

  const dir = resolveTargetDir(workspace, resource);
  let flowId: string | undefined;
  let name: string | undefined;
  let bannerError: string | null = null;

  while (true) {
    const submission = await showCreationPanel({
      title: 'New DATAMIMIC File from Template',
      dir,
      flows,
      initialFlowId: flowId,
      initialName: name,
      bannerError,
    });
    if (!submission) {
      return;
    }

    flowId = submission.flowId;
    name = submission.name;

    const prepared = await platform.creationService.prepare({
      flows,
      dir,
      submission,
      project: workspace.project,
      auth,
      checkExisting: false,
    });
    if (prepared.kind === 'invalid') {
      bannerError = prepared.error;
      continue;
    }
    if (prepared.kind === 'staleContext') {
      void vscode.window.showWarningMessage(prepared.reason);
      return;
    }

    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Creating file on DATAMIMIC Platform…',
          cancellable: false,
        },
        () =>
          platform.creationService.execute({
            prepared: prepared.prepared,
            workspace: workspace.workspace,
            auth,
          }),
      );
      if (result.kind === 'staleContext') {
        void vscode.window.showWarningMessage(result.reason);
        return;
      }
      if (result.kind === 'created') {
        await openCreatedAndNotify(result.files);
      }
      return;
    } catch (error) {
      if (
        error instanceof PlatformException &&
        (error.status === 412 || error.code === PlatformErrorCode.FILE_DESTINATION_EXISTS || (error.status >= 400 && error.status < 500))
      ) {
        bannerError = error.detail;
        continue;
      }
      void vscode.window.showErrorMessage(
        `Could not create file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
  }
}

async function runFromFileWizard(
  platform: CreationUiHost,
  options: {
    title: string;
    chooserTitle: string;
    filters: Record<string, string[]>;
    resource?: vscode.Uri;
    buildFlows: (source: string, dir: string, sourceProjectPath: string | null) => CreationFlow[];
  },
): Promise<void> {
  const workspace = platform.activeWorkspace;
  const auth = platform.currentAuthContext();
  if (!workspace || !auth) {
    void vscode.window.showWarningMessage('Open a synced DATAMIMIC project folder first.');
    return;
  }

  const dir = resolveTargetDir(workspace, options.resource);
  let source: string | null = null;

  if (options.resource && options.resource.scheme === 'file') {
    const candidate = path.resolve(options.resource.fsPath);
    try {
      if (fs.statSync(candidate).isFile()) {
        const rel = workspace.paths.pathOf(candidate);
        if (options.buildFlows(candidate, dir, rel).length > 0) {
          source = candidate;
        }
      }
    } catch {
      // Fall through to file chooser.
    }
  }

  if (!source) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: options.filters,
      title: options.chooserTitle,
    });
    if (!picked || picked.length === 0) {
      return;
    }
    source = path.resolve(picked[0].fsPath);
  }

  await saveIfOpen(source);

  const srcErr = sourceProblem(source);
  if (srcErr) {
    void vscode.window.showErrorMessage(srcErr);
    return;
  }

  const sourceProjectPath = workspace.paths.pathOf(source);
  const flows = options.buildFlows(source, dir, sourceProjectPath);
  if (flows.length === 0) {
    void vscode.window.showWarningMessage(`Unsupported file type: ${path.basename(source)}.`);
    return;
  }

  let flowId: string | undefined;
  let name: string | undefined;
  let values: Record<string, string> | undefined;
  let bannerError: string | null = null;

  while (true) {
    const submission = await showCreationPanel({
      title: options.title,
      dir,
      flows,
      initialFlowId: flowId,
      initialName: name,
      initialValues: values,
      bannerError,
    });
    if (!submission) {
      return;
    }

    flowId = submission.flowId;
    name = submission.name;
    values = { ...submission.values };

    let prepared;
    try {
      prepared = await platform.creationService.prepare({
        flows,
        dir,
        submission,
        project: workspace.project,
        auth,
        checkExisting: true,
      });
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not check existing platform files: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (prepared.kind === 'invalid') {
      bannerError = prepared.error;
      continue;
    }
    if (prepared.kind === 'staleContext') {
      void vscode.window.showWarningMessage(prepared.reason);
      return;
    }

    if (prepared.existingTargets.length > 0) {
      const replace = await vscode.window.showWarningMessage(
        `The platform already has these files and will replace them:\n${prepared.existingTargets.join('\n')}`,
        { modal: true },
        'Replace',
        'Back',
      );
      if (replace === 'Back') {
        bannerError = null;
        continue;
      }
      if (replace !== 'Replace') {
        return;
      }
    }

    const abort = new AbortController();
    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `${options.title}: uploading and generating…`,
          cancellable: true,
        },
        async (_progress, token) => {
          token.onCancellationRequested(() => abort.abort());
          return platform.creationService.execute({
            prepared: prepared.prepared,
            workspace: workspace.workspace,
            auth,
            signal: abort.signal,
          });
        },
      );

      if (result.kind === 'staleContext') {
        void vscode.window.showWarningMessage(result.reason);
        return;
      }
      if (result.kind === 'stillRunning') {
        void vscode.window.showInformationMessage(
          `The platform is still running upload task ${result.taskId}. Generated files will sync automatically once it completes.`,
        );
        return;
      }
      await openCreatedAndNotify(result.files);
      return;
    } catch (error) {
      if (error instanceof CancellationError) {
        void vscode.window.showInformationMessage(
          'Stopped waiting. The platform continues generating files in the background and they will sync when finished.',
        );
        return;
      }
      if (error instanceof PlatformException && error.code === PlatformErrorCode.UPLOAD_GENERATE_ALREADY_RUNNING) {
        void vscode.window.showWarningMessage(error.detail);
        return;
      }
      if (error instanceof PlatformException && error.status >= 400 && error.status < 500) {
        bannerError = error.detail;
        continue;
      }
      if (error instanceof UploadFailedError) {
        void vscode.window.showErrorMessage(
          `Platform generation failed: ${error.message} (Some files may already have been written on the platform.)`,
        );
        return;
      }
      void vscode.window.showErrorMessage(
        `Upload failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
  }
}

/** Composition root for "DATAMIMIC: Generate Model from File…". */
export async function generateModelFromFileCommand(
  platform: CreationUiHost,
  resource?: vscode.Uri,
): Promise<void> {
  await runFromFileWizard(platform, {
    title: 'Generate DATAMIMIC Model from File',
    chooserTitle: 'Select a JSON, XML, or CSV source file',
    filters: { 'Supported Data Files': ['json', 'xml', 'csv'] },
    resource,
    buildFlows: (source, dir, sourceProjectPath) => {
      const sample = source.toLowerCase().endsWith('.csv') ? readTextSample(source, CSV_SAMPLE_BYTES) : '';
      return modelFlows(source, dir, sourceProjectPath, sample);
    },
  });
}

/** Composition root for "DATAMIMIC: Migrate File (GWA / AMA)…". */
export async function migrateFromFileCommand(
  platform: CreationUiHost,
  resource?: vscode.Uri,
): Promise<void> {
  await runFromFileWizard(platform, {
    title: 'DATAMIMIC Migration (GWA / AMA)',
    chooserTitle: 'Select a GWA (.xlsm) or AMA (.ama) file',
    filters: { 'GWA / AMA Files': ['xlsm', 'ama'] },
    resource,
    buildFlows: (source) => migrationFlows(source),
  });
}
