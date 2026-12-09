// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type NotMatchedAction,
  OperateRequest,
  type OperateRow,
  operateCommand,
  operateFormatOf,
  renderOperateResponse,
} from '../../core/generation/operateRequest.js';
import type { PlatformOrigin } from '../../core/platformHttp.js';
import type { DatamimicPlatformService } from '../platformService.js';
import { escapeHtml, newNonce, safeInlineJson } from '../webviewHtml.js';

interface OperateMessage {
  type: 'preview' | 'copyCurl' | 'saveBody' | 'runNow' | 'buildCommand';
  taskRef?: string;
  action?: NotMatchedAction;
  rows?: OperateRow[];
  opName?: string;
  opPath?: string;
  opValue?: string;
  rowIndex?: number;
}

/** Opens the Artifact Operate API curl builder & Run Now webview for an XML or JSON artifact. */
export function openOperatePanel(
  platform: DatamimicPlatformService,
  origin: PlatformOrigin,
  projectId: string,
  taskId: string,
  artifactPath: string,
): void {
  const format = operateFormatOf(artifactPath);
  if (!format) {
    void vscode.window.showWarningMessage('The Operate API supports XML and JSON artifacts only.');
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'datamimic.operateBuilder',
    `Operate: ${path.basename(artifactPath)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true },
  );

  panel.webview.html = renderOperateHtml(panel.webview, origin.value, projectId, taskId, artifactPath, format);

  panel.webview.onDidReceiveMessage(async (msg: OperateMessage) => {
    const taskRef = msg.taskRef === 'latest' ? 'latest' : taskId;
    const action: NotMatchedAction = msg.action === 'error' ? 'error' : 'warn';
    const rows: OperateRow[] = msg.rows ?? [];

    if (msg.type === 'buildCommand') {
      const op = format.operations.find((o) => o.name === msg.opName);
      if (!op) {
        return;
      }
      try {
        const cmd = operateCommand(op, msg.opPath ?? '', msg.opValue ?? '');
        void panel.webview.postMessage({ type: 'commandBuilt', rowIndex: msg.rowIndex ?? 0, command: cmd, error: null });
      } catch (error) {
        void panel.webview.postMessage({
          type: 'commandBuilt',
          rowIndex: msg.rowIndex ?? 0,
          command: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    const request = new OperateRequest(artifactPath, action, rows);
    const bodyProblems = request.problems();
    const scriptProblems = request.scriptProblems();
    let scriptText = '';
    if (bodyProblems.length === 0 && scriptProblems.length === 0) {
      scriptText = request.script(origin.value, projectId, taskRef);
    }

    if (msg.type === 'preview') {
      void panel.webview.postMessage({
        type: 'rendered',
        body: request.body(),
        script: scriptText,
        bodyProblems,
        scriptProblems,
      });
      return;
    }

    if (msg.type === 'copyCurl') {
      if (!scriptText) {
        void vscode.window.showWarningMessage(bodyProblems[0] ?? scriptProblems[0] ?? 'Fix validation errors first.');
        return;
      }
      await vscode.env.clipboard.writeText(scriptText);
      void vscode.window.showInformationMessage('Copied Operate curl script (uses $PROJECT_TOKEN).');
      return;
    }

    if (msg.type === 'saveBody') {
      if (bodyProblems.length > 0) {
        void vscode.window.showWarningMessage(bodyProblems[0]);
        return;
      }
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), 'request.json')),
        filters: { JSON: ['json'] },
        title: 'Save Operate request.json',
      });
      if (target) {
        fs.writeFileSync(target.fsPath, request.body(), 'utf8');
        void vscode.window.showInformationMessage(`Saved ${target.fsPath}.`);
      }
      return;
    }

    if (msg.type === 'runNow') {
      if (bodyProblems.length > 0) {
        void vscode.window.showWarningMessage(bodyProblems[0]);
        return;
      }
      void panel.webview.postMessage({ type: 'runResult', running: true, output: 'Running against platform…', error: null });
      try {
        const api = platform.generation.boundTo(origin);
        const response = await api.operate(projectId, taskRef, request.body());
        void panel.webview.postMessage({
          type: 'runResult',
          running: false,
          output: renderOperateResponse(response),
          error: null,
        });
      } catch (error) {
        void panel.webview.postMessage({
          type: 'runResult',
          running: false,
          output: '',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
}

function renderOperateHtml(
  webview: vscode.Webview,
  origin: string,
  projectId: string,
  taskId: string,
  artifactPath: string,
  format: { extension: string; pathKind: string; operations: readonly { name: string; takesValue: boolean }[] },
): string {
  const nonce = newNonce();
  const opsJson = safeInlineJson(format.operations);
  const safeArtifact = escapeHtml(artifactPath);
  const safeTaskId = escapeHtml(taskId);
  const safeOrigin = escapeHtml(origin);
  const safeProjectShort = escapeHtml(projectId.slice(0, 8));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Build Operate curl</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 14px; font-size: 13px; }
  .row-inline { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 10px; }
  label { font-size: 12px; color: var(--vscode-descriptionForeground); }
  select, input, textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 4px 6px; font-family: var(--vscode-font-family); font-size: 12px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 10px; border-radius: 2px; cursor: pointer; font-size: 12px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .card { border: 1px solid var(--vscode-panel-border); padding: 10px; border-radius: 4px; margin-bottom: 10px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 8px; overflow: auto; max-height: 240px; font-family: var(--vscode-editor-font-family); font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  .error { color: var(--vscode-errorForeground); font-size: 12px; margin: 4px 0; }
  .ops-list { margin: 6px 0; }
  .op-chip { display: flex; align-items: center; gap: 6px; font-family: var(--vscode-editor-font-family); font-size: 12px; padding: 2px 0; }
</style>
</head>
<body>
  <h3 style="margin-top:0;">Artifact Operate API — ${safeArtifact}</h3>
  <div class="row-inline">
    <label>Task:
      <select id="taskRef">
        <option value="${safeTaskId}">Selected task (${escapeHtml(taskId.slice(0, 8))})</option>
        <option value="latest">latest</option>
      </select>
    </label>
    <label>Unmatched operation:
      <select id="action">
        <option value="warn">warn</option>
        <option value="error">error</option>
      </select>
    </label>
    <span style="color:var(--vscode-descriptionForeground); font-size:12px;">${safeOrigin} · ${safeProjectShort}</span>
  </div>

  <div id="rowsContainer"></div>
  <div class="row-inline">
    <button id="addRowBtn" class="secondary">+ Add Row</button>
    <button id="copyCurlBtn">Copy curl</button>
    <button id="saveBodyBtn" class="secondary">Save as request.json…</button>
    <button id="runNowBtn">Run Now</button>
  </div>

  <div id="problems" class="error"></div>

  <div class="grid">
    <div>
      <strong>curl Command (reads $PROJECT_TOKEN)</strong>
      <pre id="curlPreview"></pre>
    </div>
    <div>
      <strong>request.json</strong>
      <pre id="bodyPreview"></pre>
    </div>
  </div>

  <div style="margin-top:10px;">
    <strong>Run Now Response</strong>
    <div id="runError" class="error"></div>
    <pre id="runOutput">(Click Run Now to execute with the IDE session)</pre>
  </div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const operations = ${opsJson};
const pathKind = ${safeInlineJson(format.pathKind)};
let rows = [{ id: 'case_1', operations: [] }];

function postPreview() {
  vscode.postMessage({
    type: 'preview',
    taskRef: document.getElementById('taskRef').value,
    action: document.getElementById('action').value,
    rows,
  });
}

function renderRows() {
  const container = document.getElementById('rowsContainer');
  container.innerHTML = '';
  rows.forEach((row, idx) => {
    const card = document.createElement('div');
    card.className = 'card';

    const top = document.createElement('div');
    top.className = 'row-inline';
    const idInput = document.createElement('input');
    idInput.value = row.id;
    idInput.placeholder = 'Row ID (e.g. case_1)';
    idInput.addEventListener('input', () => { row.id = idInput.value; postPreview(); });
    top.appendChild(idInput);

    if (rows.length > 1) {
      const rmRow = document.createElement('button');
      rmRow.className = 'secondary';
      rmRow.textContent = 'Remove Row';
      rmRow.addEventListener('click', () => { rows.splice(idx, 1); renderRows(); postPreview(); });
      top.appendChild(rmRow);
    }
    card.appendChild(top);

    const builder = document.createElement('div');
    builder.className = 'row-inline';
    const opSel = document.createElement('select');
    operations.forEach(o => {
      const opt = document.createElement('option');
      opt.value = o.name;
      opt.textContent = o.name;
      opSel.appendChild(opt);
    });
    const pathInput = document.createElement('input');
    pathInput.placeholder = pathKind + ' path';
    pathInput.style.minWidth = '180px';
    const valInput = document.createElement('input');
    valInput.placeholder = "Value (e.g. 'text' or 42)";
    valInput.style.minWidth = '160px';

    function syncValueVis() {
      const spec = operations.find(o => o.name === opSel.value);
      valInput.style.display = spec && spec.takesValue ? 'inline-block' : 'none';
    }
    opSel.addEventListener('change', syncValueVis);
    syncValueVis();

    const addOp = document.createElement('button');
    addOp.className = 'secondary';
    addOp.textContent = 'Add Operation';
    addOp.addEventListener('click', () => {
      vscode.postMessage({
        type: 'buildCommand',
        rowIndex: idx,
        opName: opSel.value,
        opPath: pathInput.value,
        opValue: valInput.value,
      });
    });

    builder.appendChild(opSel);
    builder.appendChild(pathInput);
    builder.appendChild(valInput);
    builder.appendChild(addOp);
    card.appendChild(builder);

    const opErr = document.createElement('div');
    opErr.className = 'error';
    opErr.id = 'op-err-' + idx;
    card.appendChild(opErr);

    const list = document.createElement('div');
    list.className = 'ops-list';
    row.operations.forEach((cmd, opIdx) => {
      const line = document.createElement('div');
      line.className = 'op-chip';
      const span = document.createElement('span');
      span.textContent = cmd;
      const del = document.createElement('button');
      del.className = 'secondary';
      del.textContent = '×';
      del.addEventListener('click', () => { row.operations.splice(opIdx, 1); renderRows(); postPreview(); });
      line.appendChild(span);
      line.appendChild(del);
      list.appendChild(line);
    });
    card.appendChild(list);
    container.appendChild(card);
  });
}

document.getElementById('addRowBtn').addEventListener('click', () => {
  rows.push({ id: 'case_' + (rows.length + 1), operations: [] });
  renderRows();
  postPreview();
});
document.getElementById('taskRef').addEventListener('change', postPreview);
document.getElementById('action').addEventListener('change', postPreview);
document.getElementById('copyCurlBtn').addEventListener('click', () => vscode.postMessage({
  type: 'copyCurl', taskRef: document.getElementById('taskRef').value, action: document.getElementById('action').value, rows
}));
document.getElementById('saveBodyBtn').addEventListener('click', () => vscode.postMessage({
  type: 'saveBody', taskRef: document.getElementById('taskRef').value, action: document.getElementById('action').value, rows
}));
document.getElementById('runNowBtn').addEventListener('click', () => vscode.postMessage({
  type: 'runNow', taskRef: document.getElementById('taskRef').value, action: document.getElementById('action').value, rows
}));

window.addEventListener('message', event => {
  const msg = event.data;
  if (msg.type === 'commandBuilt') {
    const errEl = document.getElementById('op-err-' + msg.rowIndex);
    if (msg.error) {
      if (errEl) errEl.textContent = msg.error;
    } else if (msg.command) {
      rows[msg.rowIndex].operations.push(msg.command);
      renderRows();
      postPreview();
    }
  } else if (msg.type === 'rendered') {
    document.getElementById('bodyPreview').textContent = msg.body;
    document.getElementById('curlPreview').textContent = msg.script || '(Fix validation issues to build curl)';
    document.getElementById('problems').textContent = [...msg.bodyProblems, ...msg.scriptProblems].join(' | ');
  } else if (msg.type === 'runResult') {
    document.getElementById('runError').textContent = msg.error || '';
    document.getElementById('runOutput').textContent = msg.output || '';
  }
});

renderRows();
postPreview();
</script>
</body>
</html>`;
}
