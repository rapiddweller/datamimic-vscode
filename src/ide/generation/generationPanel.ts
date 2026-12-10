// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { safeUnlink } from '../../core/fsUtils.js';
import {
  EMPTY_COMMENT,
  type GenerationSnapshot,
  MAX_COMMENT_LENGTH,
  type ObservedGenerationRun,
  type TaskArtifact,
  type TaskComment,
  artifactSaveTarget,
  isSucceededStatus,
  operateFormatOf,
  runRefKey,
} from '../../core/generation/index.js';
import type { DatamimicPlatformService } from '../platformService.js';
import { newNonce } from '../webviewHtml.js';
import { openOperatePanel } from './operatePanel.js';

interface TaskViewState {
  readonly key: string;
  panel: vscode.WebviewPanel;
  run: ObservedGenerationRun;
  unsubscribe: (() => void) | null;
  terminalNotified: boolean;
  artifacts: TaskArtifact[];
  artifactsLoaded: boolean;
  artifactsError: string | null;
  savedComment: TaskComment;
  commentError: string | null;
}

/** Manages Generation Run / Task detail WebviewPanels, preserving comment drafts across switches. */
export class GenerationPanelManager implements vscode.Disposable {
  private readonly openPanels = new Map<string, TaskViewState>();
  private readonly commentDrafts = new Map<string, string>();

  constructor(
    private readonly platform: DatamimicPlatformService,
    private readonly onHistoryChanged: () => void,
  ) {}

  openRun(run: ObservedGenerationRun, initialComment: TaskComment = EMPTY_COMMENT): void {
    const key = runRefKey(run.ref);
    const existing = this.openPanels.get(key);
    if (existing) {
      existing.savedComment = initialComment;
      existing.panel.reveal(vscode.ViewColumn.One);
      if (existing.run !== run) {
        // A new session epoch gives a new handle; move this view to the current observation.
        this.releaseView(existing);
        existing.run = run;
        existing.terminalNotified = false;
        this.subscribeView(existing);
        return;
      }
      void existing.run.refreshNow().catch(() => {});
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'datamimic.generationRun',
      `Generation ${run.taskId.slice(0, 8)}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );

    const view: TaskViewState = {
      key,
      panel,
      run,
      unsubscribe: null,
      terminalNotified: false,
      artifacts: [],
      artifactsLoaded: false,
      artifactsError: null,
      savedComment: initialComment,
      commentError: null,
    };
    this.openPanels.set(key, view);

    panel.webview.html = renderShellHtml(panel.webview);

    panel.webview.onDidReceiveMessage((msg: WebviewMessage) => {
      void this.handleMessage(view, msg);
    });

    // Closing the panel releases only this view's subscription; it never cancels the platform task.
    panel.onDidDispose(() => {
      this.releaseView(view);
      this.openPanels.delete(key);
    });

    this.subscribeView(view);
  }

  private subscribeView(view: TaskViewState): void {
    view.unsubscribe = view.run.subscribe((snapshot) => {
      void this.renderSnapshot(view, snapshot);
    });
  }

  private releaseView(view: TaskViewState): void {
    const unsub = view.unsubscribe;
    view.unsubscribe = null;
    unsub?.();
  }

  private async refreshView(view: TaskViewState): Promise<void> {
    try {
      await view.run.refreshNow();
    } catch {
      const latest = view.run.latest;
      if (latest) {
        await this.renderSnapshot(view, latest);
      }
    }
  }

  private async renderSnapshot(view: TaskViewState, snapshot: GenerationSnapshot): Promise<void> {
    if (isSucceededStatus(snapshot.status) && !view.artifactsLoaded) {
      try {
        view.artifacts = await view.run.artifacts();
        view.artifactsLoaded = true;
        view.artifactsError = null;
      } catch (error) {
        view.artifactsError = error instanceof Error ? error.message : String(error);
      }
    }

    if (!snapshot.needsRefresh && !view.terminalNotified) {
      view.terminalNotified = true;
      this.onHistoryChanged();
    }

    const draft = this.commentDrafts.has(view.key)
      ? this.commentDrafts.get(view.key)!
      : view.savedComment.text ?? '';

    void view.panel.webview.postMessage({
      type: 'state',
      snapshot: {
        taskId: snapshot.taskId,
        status: snapshot.status,
        unavailable: snapshot.unavailable,
        elapsedMillis: snapshot.elapsedMillis,
        log: snapshot.log,
        logCompleted: snapshot.logCompleted,
        previews: snapshot.previews,
        previewsLoaded: snapshot.previewsLoaded,
        statusError: snapshot.statusError?.message ?? null,
        logError: snapshot.logError?.message ?? null,
        previewError: snapshot.previewError?.message ?? null,
        active: snapshot.active,
      },
      artifacts: view.artifacts.map((a) => ({
        path: a.path,
        size: a.size,
        operable: operateFormatOf(a.path) !== null,
      })),
      artifactsLoaded: view.artifactsLoaded,
      artifactsError: view.artifactsError,
      comment: {
        savedText: view.savedComment.text ?? '',
        draft,
        updatedBy: view.savedComment.updatedBy,
        updatedAt: view.savedComment.updatedAt,
        error: view.commentError,
        maxLength: MAX_COMMENT_LENGTH,
      },
    });
  }

  private async handleMessage(view: TaskViewState, msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'refresh':
        view.artifactsLoaded = false;
        await this.refreshView(view);
        break;
      case 'stop':
        try {
          await view.run.stop();
          await this.refreshView(view);
          this.onHistoryChanged();
        } catch (error) {
          void vscode.window.showErrorMessage(
            `Stop failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        break;
      case 'draftChanged':
        this.commentDrafts.set(view.key, msg.text);
        break;
      case 'saveComment':
        await this.saveComment(view, msg.text);
        break;
      case 'saveArtifact':
        await this.saveArtifact(view, msg.artifactPath, msg.openAfter);
        break;
      case 'downloadAll':
        await this.downloadAllArtifacts(view);
        break;
      case 'operate':
        this.openOperate(view, msg.artifactPath);
        break;
    }
  }

  private async saveComment(view: TaskViewState, text: string): Promise<void> {
    const trimmed = text.trim();
    if (Array.from(trimmed).length > MAX_COMMENT_LENGTH) {
      view.commentError = `Comment must be at most ${MAX_COMMENT_LENGTH} characters.`;
      await this.refreshView(view);
      return;
    }
    try {
      // Bind the comment update to the run's original origin, never the currently active workspace.
      const api = this.platform.generation.boundTo(view.run.ref.auth.origin);
      const updated = await api.updateComment(view.run.projectId, view.run.taskId, trimmed);
      view.savedComment = updated;
      view.commentError = null;
      this.commentDrafts.delete(view.key);
      this.onHistoryChanged();
    } catch (error) {
      view.commentError = error instanceof Error ? error.message : String(error);
      this.commentDrafts.set(view.key, text);
    }
    await this.refreshView(view);
  }

  private async saveArtifact(view: TaskViewState, artifactPath: string, openAfter: boolean): Promise<void> {
    let targetPath: string | null = null;
    try {
      if (artifactPath.includes('/')) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: 'Select Destination Folder',
          title: `Save ${artifactPath} into folder`,
        });
        if (!picked || picked.length === 0) {
          return;
        }
        targetPath = await artifactSaveTarget(picked[0].fsPath, artifactPath, async (existing) => {
          const answer = await vscode.window.showWarningMessage(
            `${existing} already exists. Replace it?`,
            { modal: true },
            'Replace',
          );
          return answer === 'Replace';
        });
      } else {
        const picked = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(path.join(os.homedir(), artifactPath)),
          title: `Save artifact ${artifactPath}`,
        });
        targetPath = picked?.fsPath ?? null;
      }

      if (!targetPath) {
        return;
      }

      const finalTarget = targetPath;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Downloading ${artifactPath}…`,
          cancellable: true,
        },
        async (_progress, token) => {
          await streamToFileAtomic(finalTarget, async (out) =>
            view.run.downloadArtifact(artifactPath, out, () => !token.isCancellationRequested),
          );
        },
      );

      if (openAfter) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(finalTarget));
        await vscode.window.showTextDocument(doc, { preview: false });
      } else {
        void vscode.window.showInformationMessage(`Saved artifact to ${finalTarget}.`);
      }
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not save ${artifactPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async downloadAllArtifacts(view: TaskViewState): Promise<void> {
    const picked = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `artifacts-${view.run.taskId.slice(0, 8)}.zip`)),
      filters: { 'ZIP Archive': ['zip'] },
      title: 'Download All Artifacts as ZIP',
    });
    if (!picked) {
      return;
    }
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Downloading artifacts ZIP…',
          cancellable: true,
        },
        async (_progress, token) => {
          await streamToFileAtomic(picked.fsPath, async (out) =>
            view.run.downloadArtifacts(out, () => !token.isCancellationRequested),
          );
        },
      );
      void vscode.window.showInformationMessage(`Saved artifacts ZIP to ${picked.fsPath}.`);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Download failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private openOperate(view: TaskViewState, artifactPath: string): void {
    openOperatePanel(
      this.platform,
      view.run.ref.auth.origin,
      view.run.projectId,
      view.run.taskId,
      artifactPath,
    );
  }

  dispose(): void {
    for (const view of Array.from(this.openPanels.values())) {
      this.releaseView(view);
      view.panel.dispose();
    }
    this.openPanels.clear();
  }
}

async function streamToFileAtomic(
  targetPath: string,
  download: (out: fs.WriteStream) => Promise<{ publish(action: () => void): void }>,
): Promise<void> {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.datamimic-download-${randomUUID()}.tmp`);
  const out = fs.createWriteStream(tempPath);
  try {
    const fence = await download(out);
    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });
    fence.publish(() => {
      fs.renameSync(tempPath, targetPath);
    });
  } catch (error) {
    out.destroy();
    safeUnlink(tempPath);
    throw error;
  }
}

type WebviewMessage =
  | { type: 'refresh' }
  | { type: 'stop' }
  | { type: 'draftChanged'; text: string }
  | { type: 'saveComment'; text: string }
  | { type: 'saveArtifact'; artifactPath: string; openAfter: boolean }
  | { type: 'downloadAll' }
  | { type: 'operate'; artifactPath: string };

function renderShellHtml(webview: vscode.Webview): string {
  const nonce = newNonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>DATAMIMIC Generation</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 14px; }
  .header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--vscode-panel-border); }
  .badge { padding: 2px 8px; border-radius: 10px; font-weight: 600; font-size: 12px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .meta { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .spacer { flex: 1; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 10px; border-radius: 2px; cursor: pointer; font-size: 12px; }
  button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: 0.5; cursor: default; }
  .tabs { display: flex; gap: 6px; margin: 12px 0 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  .tab { background: transparent; color: var(--vscode-foreground); padding: 6px 12px; border-bottom: 2px solid transparent; border-radius: 0; }
  .tab.active { border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  .panel { display: none; }
  .panel.active { display: block; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 10px; overflow: auto; max-height: 45vh; white-space: pre-wrap; word-break: break-word; font-family: var(--vscode-editor-font-family); font-size: 12px; border-radius: 3px; }
  .error { color: var(--vscode-errorForeground); margin: 6px 0; font-size: 12px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; }
  th { background: var(--vscode-editorGroupHeader-tabsBackground); position: sticky; top: 0; }
  .table-wrap { max-height: 45vh; overflow: auto; }
  .artifact-row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--vscode-panel-border); }
  .artifact-path { font-family: var(--vscode-editor-font-family); flex: 1; }
  .comment-box { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--vscode-panel-border); }
  textarea { width: 100%; box-sizing: border-box; min-height: 64px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; font-family: var(--vscode-font-family); font-size: 13px; }
  .comment-footer { display: flex; align-items: center; gap: 10px; margin-top: 6px; }
  select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); padding: 4px 6px; margin-bottom: 8px; }
</style>
</head>
<body>
  <div class="header">
    <span id="status" class="badge">LOADING</span>
    <span id="taskId" class="meta"></span>
    <span id="elapsed" class="meta"></span>
    <div class="spacer"></div>
    <button id="refreshBtn" class="secondary">Refresh</button>
    <button id="stopBtn">Stop</button>
  </div>
  <div id="errors" class="error"></div>

  <div class="tabs">
    <button class="tab active" data-tab="logs">Logs</button>
    <button class="tab" data-tab="preview">Preview</button>
    <button class="tab" data-tab="artifacts">Artifacts</button>
  </div>

  <div id="tab-logs" class="panel active">
    <pre id="logOutput">Waiting for logs…</pre>
  </div>

  <div id="tab-preview" class="panel">
    <select id="previewSelect" style="display:none;"></select>
    <div id="previewContent" class="meta">No preview samples yet.</div>
  </div>

  <div id="tab-artifacts" class="panel">
    <div style="margin-bottom:8px;">
      <button id="downloadAllBtn" class="secondary" style="display:none;">Download All (ZIP)</button>
    </div>
    <div id="artifactsList" class="meta">Artifacts appear once the task succeeds.</div>
  </div>

  <div class="comment-box">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
      <strong>Task Comment</strong>
      <span id="commentMeta" class="meta"></span>
    </div>
    <textarea id="commentInput" placeholder="Add a comment for this generation task (up to 500 characters)…"></textarea>
    <div class="comment-footer">
      <span id="commentCount" class="meta">0/500</span>
      <span id="commentError" class="error" style="margin:0;"></span>
      <div class="spacer"></div>
      <button id="saveCommentBtn" disabled>Save Comment</button>
    </div>
  </div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let lastPreviews = [];
let selectedPreviewIdx = 0;
let savedCommentText = '';
let maxCommentLength = 500;
let commentInitialized = false;

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  });
});

document.getElementById('refreshBtn').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
document.getElementById('stopBtn').addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
document.getElementById('downloadAllBtn').addEventListener('click', () => vscode.postMessage({ type: 'downloadAll' }));

const commentInput = document.getElementById('commentInput');
const saveCommentBtn = document.getElementById('saveCommentBtn');
const commentCount = document.getElementById('commentCount');

function updateCommentControls() {
  const val = commentInput.value;
  const len = Array.from(val).length;
  commentCount.textContent = len + '/' + maxCommentLength;
  const changed = val.trim() !== savedCommentText.trim();
  saveCommentBtn.disabled = !changed || len > maxCommentLength;
}

commentInput.addEventListener('input', () => {
  updateCommentControls();
  vscode.postMessage({ type: 'draftChanged', text: commentInput.value });
});

saveCommentBtn.addEventListener('click', () => {
  vscode.postMessage({ type: 'saveComment', text: commentInput.value });
});

const previewSelect = document.getElementById('previewSelect');
previewSelect.addEventListener('change', () => {
  selectedPreviewIdx = Number(previewSelect.value) || 0;
  renderPreview();
});

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderPreview() {
  const container = document.getElementById('previewContent');
  if (!lastPreviews.length) {
    previewSelect.style.display = 'none';
    container.innerHTML = '<span class="meta">No preview samples available.</span>';
    return;
  }
  previewSelect.style.display = 'inline-block';
  previewSelect.innerHTML = lastPreviews.map((p, idx) =>
    '<option value="' + idx + '"' + (idx === selectedPreviewIdx ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>'
  ).join('');
  const current = lastPreviews[selectedPreviewIdx] || lastPreviews[0];
  if (current.kind === 'table') {
    const head = '<tr>' + current.columns.map(c => '<th>' + escapeHtml(c) + '</th>').join('') + '</tr>';
    const body = current.rows.map(r => '<tr>' + r.map(v => '<td>' + escapeHtml(v) + '</td>').join('') + '</tr>').join('');
    container.innerHTML = '<div class="table-wrap"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  } else {
    container.innerHTML = '<pre>' + escapeHtml(current.text) + '</pre>';
  }
}

window.addEventListener('message', event => {
  const msg = event.data;
  if (msg.type !== 'state') return;
  const s = msg.snapshot;
  document.getElementById('status').textContent = s.unavailable ? 'UNAVAILABLE' : (s.status || 'PENDING');
  document.getElementById('taskId').textContent = 'Task: ' + s.taskId;
  document.getElementById('elapsed').textContent = 'Elapsed: ' + (s.elapsedMillis / 1000).toFixed(1) + 's';
  document.getElementById('stopBtn').disabled = !s.active;

  const errs = [s.statusError, s.logError, s.previewError, msg.artifactsError].filter(Boolean);
  document.getElementById('errors').textContent = errs.join(' | ');
  document.getElementById('logOutput').textContent = s.log || (s.logCompleted ? '(empty log)' : 'Waiting for logs…');

  lastPreviews = s.previews || [];
  if (selectedPreviewIdx >= lastPreviews.length) selectedPreviewIdx = 0;
  renderPreview();

  const artifactsList = document.getElementById('artifactsList');
  const dlAll = document.getElementById('downloadAllBtn');
  if (!msg.artifactsLoaded) {
    dlAll.style.display = 'none';
    artifactsList.innerHTML = '<span class="meta">Artifacts appear once the task succeeds.</span>';
  } else if (!msg.artifacts.length) {
    dlAll.style.display = 'none';
    artifactsList.innerHTML = '<span class="meta">No artifacts were stored for this task.</span>';
  } else {
    dlAll.style.display = 'inline-block';
    artifactsList.innerHTML = '';
    for (const a of msg.artifacts) {
      const row = document.createElement('div');
      row.className = 'artifact-row';
      const label = document.createElement('span');
      label.className = 'artifact-path';
      label.textContent = a.path + (a.size ? ' (' + a.size + ')' : '');
      row.appendChild(label);

      const saveBtn = document.createElement('button');
      saveBtn.className = 'secondary';
      saveBtn.textContent = 'Save…';
      saveBtn.addEventListener('click', () => vscode.postMessage({ type: 'saveArtifact', artifactPath: a.path, openAfter: false }));
      row.appendChild(saveBtn);

      const openBtn = document.createElement('button');
      openBtn.className = 'secondary';
      openBtn.textContent = 'Save & Open…';
      openBtn.addEventListener('click', () => vscode.postMessage({ type: 'saveArtifact', artifactPath: a.path, openAfter: true }));
      row.appendChild(openBtn);

      if (a.operable) {
        const opBtn = document.createElement('button');
        opBtn.textContent = 'Build Operate curl…';
        opBtn.addEventListener('click', () => vscode.postMessage({ type: 'operate', artifactPath: a.path }));
        row.appendChild(opBtn);
      }
      artifactsList.appendChild(row);
    }
  }

  savedCommentText = msg.comment.savedText;
  maxCommentLength = msg.comment.maxLength;
  if (!commentInitialized) {
    commentInput.value = msg.comment.draft;
    commentInitialized = true;
  } else if (msg.comment.error === null && msg.comment.draft === msg.comment.savedText && commentInput.value.trim() === msg.comment.savedText.trim()) {
    commentInput.value = msg.comment.savedText;
  }
  const metaParts = [];
  if (msg.comment.updatedBy) metaParts.push('Last edited by ' + msg.comment.updatedBy);
  if (msg.comment.updatedAt) metaParts.push(msg.comment.updatedAt);
  document.getElementById('commentMeta').textContent = metaParts.join(' · ');
  document.getElementById('commentError').textContent = msg.comment.error || '';
  updateCommentControls();
});
</script>
</body>
</html>`;
}
