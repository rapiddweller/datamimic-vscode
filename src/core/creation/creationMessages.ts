// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { CreationFlow, Field } from './creationFlow.js';
import { embeddedProblem } from './street/createFile.js';
import { targetPaths } from './street/creationRequest.js';

/** Readonly flow metadata serialized across the webview boundary (no implementation methods). */
export interface CreationFlowDescriptor {
  readonly id: string;
  readonly label: string;
  readonly initialName: string;
  readonly fields: readonly Field[];
}

/** Validated form submission returned by the creation dialog. */
export interface CreationSubmission {
  readonly flowId: string;
  readonly name: string;
  readonly values: Readonly<Record<string, string>>;
}

export type CreationPanelMessage =
  | { readonly type: 'selectFlow'; readonly flowId: string }
  | { readonly type: 'validate'; readonly name?: string; readonly values?: Readonly<Record<string, string>> }
  | { readonly type: 'browseFile'; readonly fieldId: string }
  | { readonly type: 'submit'; readonly name?: string; readonly values?: Readonly<Record<string, string>> }
  | { readonly type: 'cancel' };

export type SubmissionValidation =
  | {
      readonly ok: true;
      readonly flow: CreationFlow;
      readonly name: string;
      readonly values: Record<string, string>;
      readonly targets: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeStringRecord(raw: unknown): Record<string, string> | null {
  if (!isRecord(raw)) {
    return null;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      return null;
    }
    out[k] = v;
  }
  return out;
}

/** Converts a CreationFlow to a readonly descriptor safe to serialize to a webview. */
export function describeCreationFlow(flow: CreationFlow): CreationFlowDescriptor {
  return {
    id: flow.id,
    label: flow.label,
    initialName: flow.initialName,
    fields: flow.fields,
  };
}

/** Decodes an untrusted message from the creation wizard webview; returns null when malformed. */
export function decodeCreationPanelMessage(raw: unknown): CreationPanelMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return null;
  }
  switch (raw.type) {
    case 'cancel':
      return { type: 'cancel' };
    case 'selectFlow':
      if (typeof raw.flowId !== 'string' || raw.flowId.length === 0) {
        return null;
      }
      return { type: 'selectFlow', flowId: raw.flowId };
    case 'browseFile':
      if (typeof raw.fieldId !== 'string' || raw.fieldId.length === 0) {
        return null;
      }
      return { type: 'browseFile', fieldId: raw.fieldId };
    case 'validate':
    case 'submit': {
      let name: string | undefined;
      if (raw.name !== undefined) {
        if (typeof raw.name !== 'string') {
          return null;
        }
        name = raw.name;
      }
      let values: Record<string, string> | undefined;
      if (raw.values !== undefined) {
        const decoded = decodeStringRecord(raw.values);
        if (!decoded) {
          return null;
        }
        values = decoded;
      }
      return {
        type: raw.type,
        ...(name !== undefined ? { name } : {}),
        ...(values !== undefined ? { values } : {}),
      };
    }
    default:
      return null;
  }
}

/** Validates a selected flow, name, field values, and embedded file inputs at the Creation boundary. */
export function validateCreationSubmission(
  flows: readonly CreationFlow[],
  dir: string,
  submission: CreationSubmission,
): SubmissionValidation {
  const flow = flows.find((f) => f.id === submission.flowId);
  if (!flow) {
    return { ok: false, error: `Unknown creation flow: ${submission.flowId}` };
  }

  const trimmedName = submission.name.trim();
  const nameErr = flow.nameProblem(trimmedName);
  if (nameErr) {
    return { ok: false, error: nameErr };
  }

  const normalizedValues: Record<string, string> = {};
  for (const field of flow.fields) {
    const rawVal = submission.values[field.id];
    const val = (rawVal ?? (field.kind === 'choice' || field.kind === 'text' ? field.default ?? '' : '')).trim();
    if (field.kind === 'choice') {
      if (!field.options.some((opt) => opt.value === val)) {
        return { ok: false, error: `Invalid option "${val}" for ${field.label}.` };
      }
      normalizedValues[field.id] = val;
    } else if (field.kind === 'text') {
      if (field.required && !val) {
        return { ok: false, error: `Enter ${field.label}.` };
      }
      normalizedValues[field.id] = val;
    } else if (field.kind === 'file') {
      if (!val) {
        return { ok: false, error: `Choose ${field.label}.` };
      }
      const fileErr = embeddedProblem(val);
      if (fileErr) {
        return { ok: false, error: fileErr };
      }
      normalizedValues[field.id] = val;
    }
  }

  try {
    const previewValues: Record<string, string> = { ...normalizedValues };
    for (const field of flow.fields) {
      if (field.kind === 'file') {
        previewValues[field.id] = previewValues[field.id] ? 'embedded' : '';
      }
    }
    const req = flow.toRequest(dir, trimmedName, previewValues);
    return {
      ok: true,
      flow,
      name: trimmedName,
      values: normalizedValues,
      targets: targetPaths(req),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
