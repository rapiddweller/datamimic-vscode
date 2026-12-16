// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import {
  type GenerationService,
  type GenerationTask,
  type ObservedGenerationRun,
  TASK_TYPES,
  type TaskType,
  describeSyncIssues,
  isSucceededStatus,
  isTerminalStatus,
} from '../../core/generation/index.js';
import type { AuthSessionContext } from '../../core/platform/index.js';
import type { ConnectedWorkspace, EditorSavePort, SyncIssue } from '../../core/workspace/index.js';

export interface GenerationUiHost {
  readonly generationService: GenerationService;
  readonly onWorkspaceChanged: vscode.Event<ConnectedWorkspace | null>;
  readonly activeWorkspace: ConnectedWorkspace | null;
  currentAuthContext(): AuthSessionContext | null;
  log(message: string): void;
}

const vscodeEditorSavePort: EditorSavePort = {
  async saveDirtyDocuments(paths) {
    const savedPaths: string[] = [];
    const failed: Array<{ path: string; reason: string }> = [];
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isDirty || doc.uri.scheme !== 'file') {
        continue;
      }
      const projectPath = paths.pathOf(doc.uri.fsPath);
      if (projectPath === null) {
        continue;
      }
      try {
        const ok = await doc.save();
        if (ok) {
          savedPaths.push(projectPath);
        } else {
          failed.push({ path: projectPath, reason: 'Document could not be saved.' });
        }
      } catch (error) {
        failed.push({
          path: projectPath,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { savedPaths, failed };
  },
};

export type TaskTreeNode =
  | { readonly kind: 'task'; readonly task: GenerationTask }
  | { readonly kind: 'pager'; readonly direction: 'prev' | 'next'; readonly page: number; readonly totalPages: number }
  | { readonly kind: 'info'; readonly label: string; readonly tooltip?: string };

/** Activity Bar view displaying paginated generation task history with comments and status. */
export class GenerationTasksProvider implements vscode.TreeDataProvider<TaskTreeNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<TaskTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  private page = 1;
  private totalPages = 1;
  private tasks: GenerationTask[] = [];
  private loading = false;
  private errorMessage: string | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: GenerationUiHost) {
    this.disposables.push(
      this.changeEmitter,
      platform.onWorkspaceChanged(() => {
        this.page = 1;
        this.tasks = [];
        this.errorMessage = null;
        void this.refresh();
      }),
    );
  }

  get currentPage(): number {
    return this.page;
  }

  async goToPage(nextPage: number): Promise<void> {
    this.page = Math.max(1, Math.min(nextPage, Math.max(1, this.totalPages)));
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const workspace = this.platform.activeWorkspace;
    const auth = this.platform.currentAuthContext();
    if (!workspace || !auth) {
      this.tasks = [];
      this.errorMessage = null;
      this.changeEmitter.fire(undefined);
      return;
    }
    this.loading = true;
    this.errorMessage = null;
    this.changeEmitter.fire(undefined);
    try {
      const result = await this.platform.generationService.history(workspace.project, auth, this.page);
      this.tasks = [...result.tasks];
      this.page = result.page;
      this.totalPages = Math.max(1, result.totalPages);
    } catch (error) {
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.platform.log(`Failed to load generation history: ${this.errorMessage}`);
    } finally {
      this.loading = false;
      this.changeEmitter.fire(undefined);
    }
  }

  getTreeItem(node: TaskTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'info': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        item.tooltip = node.tooltip ?? node.label;
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
      case 'pager': {
        const label =
          node.direction === 'prev'
            ? `Previous Page (${node.page}/${node.totalPages})`
            : `Next Page (${node.page}/${node.totalPages})`;
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon(node.direction === 'prev' ? 'chevron-left' : 'chevron-right');
        item.command = {
          command: node.direction === 'prev' ? 'datamimic.previousTasksPage' : 'datamimic.nextTasksPage',
          title: label,
        };
        return item;
      }
      case 'task': {
        const t = node.task;
        const statusLabel = t.status ?? 'UNKNOWN';
        const title = [statusLabel, t.name, t.taskId.slice(0, 8)].filter(Boolean).join(' · ');
        const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.None);
        const commentSnippet = t.comment.text
          ? t.comment.text.length > 48
            ? `${t.comment.text.slice(0, 48)}…`
            : t.comment.text
          : null;
        item.description = [commentSnippet, t.queuedAt].filter(Boolean).join(' · ');
        const tooltipLines = [
          `Task ID: ${t.taskId}`,
          `Status: ${statusLabel}`,
          t.name ? `Name: ${t.name}` : null,
          t.queuedAt ? `Queued: ${t.queuedAt}` : null,
          t.comment.text ? `Comment: ${t.comment.text}` : null,
          t.comment.updatedBy ? `Comment by: ${t.comment.updatedBy}` : null,
        ].filter((line): line is string => line !== null);
        item.tooltip = tooltipLines.join('\n');
        item.iconPath = iconForStatus(t.status);
        const running = !isTerminalStatus(t.status);
        item.contextValue = running ? 'datamimicTaskRunning' : 'datamimicTask';
        item.command = {
          command: 'datamimic.openTaskDetails',
          title: 'Open Generation Task',
          arguments: [node],
        };
        return item;
      }
    }
  }

  getChildren(element?: TaskTreeNode): TaskTreeNode[] {
    if (element || !this.platform.activeWorkspace) {
      return [];
    }
    if (this.loading) {
      return [{ kind: 'info', label: 'Loading generation tasks…' }];
    }
    if (this.errorMessage) {
      return [{ kind: 'info', label: `Error: ${this.errorMessage}`, tooltip: this.errorMessage }];
    }
    if (this.tasks.length === 0) {
      return [{ kind: 'info', label: 'No generation tasks yet.' }];
    }

    const items: TaskTreeNode[] = [];
    if (this.page > 1) {
      items.push({ kind: 'pager', direction: 'prev', page: this.page - 1, totalPages: this.totalPages });
    }
    for (const task of this.tasks) {
      items.push({ kind: 'task', task });
    }
    if (this.page < this.totalPages) {
      items.push({ kind: 'pager', direction: 'next', page: this.page + 1, totalPages: this.totalPages });
    }
    return items;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

function iconForStatus(status: GenerationTask['status']): vscode.ThemeIcon {
  if (!status || !isTerminalStatus(status)) {
    return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.blue'));
  }
  if (isSucceededStatus(status)) {
    return new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
  }
  if (status === 'CANCELLED' || status === 'DELETED') {
    return new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('descriptionForeground'));
  }
  return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
}

interface DatamimicTaskDefinition extends vscode.TaskDefinition {
  type: 'datamimic';
  taskType: TaskType;
}

/** Native VS Code TaskProvider for running DATAMIMIC Platform generation tasks from tasks.json or Run Task. */
export class DatamimicTaskProvider implements vscode.TaskProvider {
  static readonly type = 'datamimic';

  constructor(
    private readonly platform: GenerationUiHost,
    private readonly onRunStarted: (run: ObservedGenerationRun) => void,
  ) {}

  provideTasks(): vscode.Task[] {
    if (!this.platform.activeWorkspace) {
      return [];
    }
    return TASK_TYPES.map((entry) =>
      this.buildTask({ type: 'datamimic', taskType: entry.value }, `Generate Data (${entry.label})`),
    );
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const def = task.definition as Partial<DatamimicTaskDefinition>;
    if (def.type !== 'datamimic') {
      return undefined;
    }
    const taskType: TaskType = TASK_TYPES.some((t) => t.value === def.taskType)
      ? (def.taskType as TaskType)
      : 'standard';
    return this.buildTask({ ...def, type: 'datamimic', taskType }, task.name || `Generate Data (${taskType})`);
  }

  private buildTask(definition: DatamimicTaskDefinition, name: string): vscode.Task {
    const execution = new vscode.CustomExecution(async () => new GenerationPseudoterminal(
      this.platform,
      definition.taskType,
      this.onRunStarted,
    ));
    return new vscode.Task(definition, vscode.TaskScope.Workspace, name, 'DATAMIMIC', execution);
  }
}

class GenerationPseudoterminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  public readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number>();
  public readonly onDidClose = this.closeEmitter.event;

  private closed = false;
  private finished = false;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly platform: GenerationUiHost,
    private readonly taskType: TaskType,
    private readonly onRunStarted: (run: ObservedGenerationRun) => void,
  ) {}

  open(): void {
    void this.execute();
  }

  /** Closing the terminal releases only its own subscription; it never cancels the platform task. */
  close(): void {
    this.closed = true;
    this.release();
  }

  private release(): void {
    const unsub = this.unsubscribe;
    this.unsubscribe = null;
    unsub?.();
  }

  private finish(code: number): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.release();
    this.closeEmitter.fire(code);
  }

  private writeLine(text: string): void {
    this.writeEmitter.fire(`${text.replace(/\r?\n/g, '\r\n')}\r\n`);
  }

  private async execute(): Promise<void> {
    const workspace = this.platform.activeWorkspace;
    if (!workspace) {
      this.writeLine('No connected DATAMIMIC project folder in this window.');
      this.closeEmitter.fire(1);
      return;
    }

    let run: ObservedGenerationRun | UnobservedRun | null;
    try {
      this.writeLine(`Syncing local files for "${workspace.identity.projectName}"…`);
      run = await prepareAndDispatchGeneration(this.platform, this.taskType);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.writeLine(`Generation failed: ${detail}`);
      this.closeEmitter.fire(1);
      return;
    }
    if (!run) {
      this.writeLine('Generation cancelled before dispatch.');
      this.closeEmitter.fire(1);
      return;
    }
    if ('unobserved' in run) {
      // The task cannot report a result, so it must not end as successful.
      this.writeLine(run.unobserved);
      this.closeEmitter.fire(1);
      return;
    }
    if (this.closed) {
      return;
    }
    this.writeLine(`Accepted task ${run.taskId}.`);

    let printedChars = 0;
    const unsubscribe = run.subscribe(
      (snap) => {
        if (this.closed || this.finished) {
          return;
        }
        if (snap.log.length > printedChars) {
          this.writeEmitter.fire(snap.log.slice(printedChars).replace(/\r?\n/g, '\r\n'));
          printedChars = snap.log.length;
        }
        if (!snap.needsRefresh) {
          this.writeLine('');
          if (snap.unavailable) {
            this.writeLine('Generation status is unavailable on the platform.');
            this.finish(1);
            return;
          }
          this.writeLine(`Generation finished with status: ${snap.status ?? 'UNKNOWN'}`);
          this.finish(isSucceededStatus(snap.status) ? 0 : 1);
        }
      },
      () => {
        if (this.closed || this.finished) {
          return;
        }
        // Local observation ended (sign-out or shutdown). The platform task can still run.
        this.writeLine('');
        this.writeLine(
          `Stopped watching task ${run.taskId}. Open it from the Generation Tasks view to see its status.`,
        );
        this.finish(1);
      },
    );
    if (this.finished || this.closed) {
      // The first callback already finished the terminal before the handle was stored.
      unsubscribe();
    } else {
      this.unsubscribe = unsubscribe;
    }
    this.onRunStarted(run);
  }
}

async function confirmUnsyncedOverride(issues: readonly SyncIssue[]): Promise<'proceed' | 'cancel'> {
  const list = describeSyncIssues(issues).join('\n');
  const answer = await vscode.window.showWarningMessage(
    `These files have changes that are not on the platform, so the run would not use them:\n${list}`,
    { modal: true },
    'Generate Anyway',
  );
  return answer === 'Generate Anyway' ? 'proceed' : 'cancel';
}

/** A run that the platform accepted but that this window cannot observe. */
interface UnobservedRun {
  readonly unobserved: string;
}

/** Shared save -> sync -> warn -> dispatch helper used by both commands and native VS Code Tasks. */
async function prepareAndDispatchGeneration(
  platform: GenerationUiHost,
  taskType: TaskType,
): Promise<ObservedGenerationRun | UnobservedRun | null> {
  const workspace = platform.activeWorkspace;
  if (!workspace) {
    throw new Error('Open a synced DATAMIMIC project folder before generating data.');
  }
  const auth = platform.currentAuthContext();
  if (!auth) {
    throw new Error('Sign in to a DATAMIMIC Platform before generating data.');
  }

  const outcome = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Starting data generation for ${workspace.identity.projectName}…`,
      cancellable: false,
    },
    async (progress) =>
      platform.generationService.start({
        workspace: workspace.workspace,
        auth,
        taskType,
        editorSaver: vscodeEditorSavePort,
        flushTimeoutMs: 15_000,
        confirmOverride: confirmUnsyncedOverride,
        onStage: (stage) => {
          progress.report({
            message:
              stage === 'flushing'
                ? 'Saving DATAMIMIC files to the platform…'
                : 'Dispatching generation task…',
          });
        },
      }),
  );

  if (outcome.kind === 'cancelled') {
    return null;
  }
  if (outcome.kind === 'startedUnobserved') {
    return { unobserved: outcome.reason };
  }
  if (outcome.kind === 'blocked') {
    throw new Error(describeSyncIssues(outcome.issues).join('; ') || 'Could not start generation.');
  }
  return outcome.run;
}

/** Interactive generation launcher for the Command Palette and sidebar toolbar. */
export async function launchGenerationInteractive(
  platform: GenerationUiHost,
  onRunStarted: (run: ObservedGenerationRun) => void,
): Promise<void> {
  const workspace = platform.activeWorkspace;
  if (!workspace) {
    void vscode.window.showWarningMessage('Open a synced DATAMIMIC project folder before generating data.');
    return;
  }

  const picked = await vscode.window.showQuickPick(
    TASK_TYPES.map((t) => ({ label: t.label, description: t.value, taskType: t.value })),
    { title: `Generate Data for ${workspace.identity.projectName}`, placeHolder: 'Select a task type' },
  );
  if (!picked) {
    return;
  }

  try {
    const run = await prepareAndDispatchGeneration(platform, picked.taskType);
    if (run && 'unobserved' in run) {
      void vscode.window.showWarningMessage(run.unobserved);
    } else if (run) {
      onRunStarted(run);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Generation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
