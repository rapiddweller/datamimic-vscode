// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import type { CreationFlow, Field } from '../../../core/creation/creationFlow.js';
import { embeddedProblem } from '../../../core/creation/street/createFile.js';
import { targetPaths } from '../../../core/creation/street/creationRequest.js';
import { escapeHtml, newNonce, safeInlineJson } from '../../webviewHtml.js';

export interface CreationDialogInput {
  readonly title: string;
  readonly dir: string;
  readonly flows: readonly CreationFlow[];
  readonly initialFlowId?: string;
  readonly initialName?: string;
  readonly initialValues?: Record<string, string>;
  readonly bannerError?: string | null;
}

export interface CreationDialogSubmission {
  readonly flow: CreationFlow;
  readonly name: string;
  readonly values: Record<string, string>;
}

interface IncomingMessage {
  type: 'selectFlow' | 'validate' | 'browseFile' | 'submit' | 'cancel';
  flowId?: string;
  name?: string;
  values?: Record<string, string>;
  fieldId?: string;
}

/**
 * Generic Truck webview dialog for creating DATAMIMIC files.
 * Displays any CreationFlow without referencing flow names or extension literals.
 */
export function showCreationPanel(input: CreationDialogInput): Promise<CreationDialogSubmission | null> {
  if (input.flows.length === 0) {
    return Promise.resolve(null);
  }

  return new Promise<CreationDialogSubmission | null>((resolve) => {
    let settled = false;
    const finish = (result: CreationDialogSubmission | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const panel = vscode.window.createWebviewPanel(
      'datamimic.creationWizard',
      input.title,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );

    const flowMap = new Map<string, CreationFlow>();
    for (const flow of input.flows) {
      flowMap.set(flow.id, flow);
    }

    const initialFlow = (input.initialFlowId ? flowMap.get(input.initialFlowId) : undefined) ?? input.flows[0];
    let currentFlow = initialFlow;
    let currentName = input.initialName ?? initialFlow.initialName;
    let currentValues: Record<string, string> = {
      ...defaultValuesFor(initialFlow),
      ...(input.initialValues ?? {}),
    };

    const serializeFlows = input.flows.map((f) => ({
      id: f.id,
      label: f.label,
      initialName: f.initialName,
      fields: f.fields,
    }));

    const computeValidation = (
      flow: CreationFlow,
      name: string,
      values: Record<string, string>,
    ): { error: string | null; targets: readonly string[] } => {
      const nameErr = flow.nameProblem(name.trim());
      if (nameErr) {
        return { error: nameErr, targets: [] };
      }
      for (const field of flow.fields) {
        const val = (values[field.id] ?? '').trim();
        if (field.kind === 'text' && field.required && !val) {
          return { error: `Enter ${field.label}.`, targets: [] };
        }
        if (field.kind === 'file') {
          if (!val) {
            return { error: `Choose ${field.label}.`, targets: [] };
          }
          const fileErr = embeddedProblem(val);
          if (fileErr) {
            return { error: fileErr, targets: [] };
          }
        }
      }
      try {
        const previewValues = { ...values };
        for (const field of flow.fields) {
          if (field.kind === 'file') {
            previewValues[field.id] = previewValues[field.id] ? 'embedded' : '';
          }
        }
        const req = flow.toRequest(input.dir, name.trim(), previewValues);
        return { error: null, targets: targetPaths(req) };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), targets: [] };
      }
    };

    const sendState = (bannerError: string | null = null) => {
      const validation = computeValidation(currentFlow, currentName, currentValues);
      void panel.webview.postMessage({
        type: 'state',
        flowId: currentFlow.id,
        name: currentName,
        values: currentValues,
        error: validation.error,
        targets: validation.targets,
        bannerError,
      });
    };

    panel.webview.html = renderCreationHtml(panel.webview, input.title, input.dir, serializeFlows);

    panel.webview.onDidReceiveMessage(async (msg: IncomingMessage) => {
      switch (msg.type) {
        case 'selectFlow': {
          const next = msg.flowId ? flowMap.get(msg.flowId) : undefined;
          if (!next) {
            return;
          }
          const prevInitial = currentFlow.initialName;
          currentFlow = next;
          if (!currentName || currentName === prevInitial) {
            currentName = next.initialName;
          }
          currentValues = defaultValuesFor(next);
          sendState(null);
          break;
        }
        case 'validate': {
          currentName = msg.name ?? currentName;
          currentValues = { ...currentValues, ...(msg.values ?? {}) };
          sendState(null);
          break;
        }
        case 'browseFile': {
          const field = currentFlow.fields.find((f): f is Extract<Field, { kind: 'file' }> => f.kind === 'file' && f.id === msg.fieldId);
          if (!field) {
            return;
          }
          const filters: Record<string, string[]> =
            field.extensions.length > 0 ? { [field.label]: [...field.extensions] } : {};
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters,
            title: `Select ${field.label}`,
          });
          if (picked && picked.length > 0) {
            currentValues = { ...currentValues, [field.id]: picked[0].fsPath };
            sendState(null);
          }
          break;
        }
        case 'submit': {
          currentName = (msg.name ?? currentName).trim();
          currentValues = { ...currentValues, ...(msg.values ?? {}) };
          const check = computeValidation(currentFlow, currentName, currentValues);
          if (check.error) {
            sendState(check.error);
            return;
          }
          finish({ flow: currentFlow, name: currentName, values: { ...currentValues } });
          panel.dispose();
          break;
        }
        case 'cancel': {
          finish(null);
          panel.dispose();
          break;
        }
      }
    });

    panel.onDidDispose(() => {
      finish(null);
    });

    sendState(input.bannerError ?? null);
  });
}

function defaultValuesFor(flow: CreationFlow): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of flow.fields) {
    if (field.kind === 'choice') {
      values[field.id] = field.default;
    } else if (field.kind === 'text') {
      values[field.id] = field.default ?? '';
    } else {
      values[field.id] = '';
    }
  }
  return values;
}

function renderCreationHtml(
  webview: vscode.Webview,
  title: string,
  dir: string,
  flows: ReadonlyArray<{ id: string; label: string; initialName: string; fields: readonly Field[] }>,
): string {
  const nonce = newNonce();
  const safeTitle = escapeHtml(title);
  const safeDir = escapeHtml(dir || '/ (project root)');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>${safeTitle}</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 18px; max-width: 680px; }
  h2 { margin-top: 0; font-size: 16px; }
  .field { margin-bottom: 12px; }
  label { display: block; font-size: 12px; margin-bottom: 4px; color: var(--vscode-descriptionForeground); }
  input[type="text"], select { width: 100%; box-sizing: border-box; padding: 6px 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); font-size: 13px; }
  .file-row { display: flex; gap: 6px; }
  .file-row input { flex: 1; }
  details { margin: 12px 0; border: 1px solid var(--vscode-panel-border); padding: 8px 10px; border-radius: 3px; }
  summary { cursor: pointer; font-size: 12px; font-weight: 600; }
  .banner { padding: 8px 10px; border-radius: 3px; background: var(--vscode-inputValidation-errorBackground); border: 1px solid var(--vscode-inputValidation-errorBorder); margin-bottom: 12px; font-size: 12px; }
  .error { color: var(--vscode-errorForeground); font-size: 12px; min-height: 16px; margin-bottom: 8px; }
  .preview { font-size: 12px; color: var(--vscode-descriptionForeground); margin: 10px 0; font-family: var(--vscode-editor-font-family); }
  .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; border-radius: 2px; cursor: pointer; font-size: 13px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
  <h2>${safeTitle}</h2>
  <div id="banner" class="banner" style="display:none;"></div>
  <div class="field">
    <label>Destination folder</label>
    <input type="text" value="${safeDir}" disabled />
  </div>
  <div class="field">
    <label for="flowSelect">Type</label>
    <select id="flowSelect"></select>
  </div>
  <div class="field">
    <label for="nameInput">Name</label>
    <input id="nameInput" type="text" placeholder="Enter file name" />
  </div>
  <div id="dynamicFields"></div>
  <div id="targetsPreview" class="preview"></div>
  <div id="validationError" class="error"></div>
  <div class="actions">
    <button id="cancelBtn" class="secondary">Cancel</button>
    <button id="submitBtn">Create</button>
  </div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const flows = ${safeInlineJson(flows)};
const flowSelect = document.getElementById('flowSelect');
const nameInput = document.getElementById('nameInput');
const dynamicFields = document.getElementById('dynamicFields');
const targetsPreview = document.getElementById('targetsPreview');
const validationError = document.getElementById('validationError');
const banner = document.getElementById('banner');
const submitBtn = document.getElementById('submitBtn');

let currentFlowId = flows[0]?.id || '';
let fieldValues = {};

for (const flow of flows) {
  const opt = document.createElement('option');
  opt.value = flow.id;
  opt.textContent = flow.label;
  flowSelect.appendChild(opt);
}

flowSelect.addEventListener('change', () => {
  vscode.postMessage({ type: 'selectFlow', flowId: flowSelect.value });
});

nameInput.addEventListener('input', () => {
  vscode.postMessage({ type: 'validate', name: nameInput.value, values: fieldValues });
});

document.getElementById('cancelBtn').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
submitBtn.addEventListener('click', () => vscode.postMessage({ type: 'submit', name: nameInput.value, values: fieldValues }));

function renderFields(flow) {
  dynamicFields.innerHTML = '';
  const basic = flow.fields.filter(f => !(f.kind === 'text' && f.advanced));
  const advanced = flow.fields.filter(f => f.kind === 'text' && f.advanced);

  const appendField = (parent, field) => {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const label = document.createElement('label');
    label.textContent = field.label + (field.kind === 'text' && field.required ? ' *' : '');
    wrap.appendChild(label);

    if (field.kind === 'choice') {
      const sel = document.createElement('select');
      for (const opt of field.options) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        if ((fieldValues[field.id] ?? field.default) === opt.value) el.selected = true;
        sel.appendChild(el);
      }
      sel.addEventListener('change', () => {
        fieldValues[field.id] = sel.value;
        vscode.postMessage({ type: 'validate', name: nameInput.value, values: fieldValues });
      });
      wrap.appendChild(sel);
    } else if (field.kind === 'text') {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = fieldValues[field.id] ?? field.default ?? '';
      inp.placeholder = field.hint || '';
      inp.addEventListener('input', () => {
        fieldValues[field.id] = inp.value;
        vscode.postMessage({ type: 'validate', name: nameInput.value, values: fieldValues });
      });
      wrap.appendChild(inp);
    } else if (field.kind === 'file') {
      const row = document.createElement('div');
      row.className = 'file-row';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.readOnly = true;
      inp.value = fieldValues[field.id] || '';
      inp.placeholder = 'Choose a file…';
      const btn = document.createElement('button');
      btn.className = 'secondary';
      btn.textContent = 'Browse…';
      btn.addEventListener('click', () => vscode.postMessage({ type: 'browseFile', fieldId: field.id }));
      row.appendChild(inp);
      row.appendChild(btn);
      wrap.appendChild(row);
    }
    parent.appendChild(wrap);
  };

  basic.forEach(f => appendField(dynamicFields, f));
  if (advanced.length > 0) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Advanced options';
    details.appendChild(summary);
    advanced.forEach(f => appendField(details, f));
    dynamicFields.appendChild(details);
  }
}

let lastRenderedFlowId = '';
window.addEventListener('message', event => {
  const msg = event.data;
  if (msg.type !== 'state') return;
  const flowChanged = msg.flowId !== lastRenderedFlowId;
  currentFlowId = msg.flowId;
  flowSelect.value = msg.flowId;
  fieldValues = msg.values || {};
  if (document.activeElement !== nameInput || flowChanged) {
    nameInput.value = msg.name || '';
  }
  const flow = flows.find(f => f.id === msg.flowId);
  if (flow && (flowChanged || flow.fields.some(f => f.kind === 'file'))) {
    renderFields(flow);
    lastRenderedFlowId = msg.flowId;
  }
  if (msg.bannerError) {
    banner.textContent = msg.bannerError;
    banner.style.display = 'block';
  } else {
    banner.style.display = 'none';
  }
  validationError.textContent = msg.error || '';
  targetsPreview.textContent = msg.targets && msg.targets.length > 0 ? 'Creates: ' + msg.targets.join(', ') : '';
  submitBtn.disabled = Boolean(msg.error);
});
</script>
</body>
</html>`;
}
