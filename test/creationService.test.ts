// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import {
  CreationService,
  decodeCreationPanelMessage,
  validateCreationSubmission,
  type CreationFlow,
} from '../src/core/creation/index.js';
import { createProjectRef } from '../src/core/platform/index.js';
import { PlatformOrigin } from '../src/core/platformHttp.js';
import type { UploadTaskApi, WorkspaceApi } from '../src/core/workspace/index.js';

const origin = PlatformOrigin.parse('https://platform.example.com');
const project = createProjectRef(origin, 'p1');

function context(epoch: number) {
  return {
    epoch,
    origin,
    isCurrent: () => true,
    assertCurrent: () => {},
    runIfCurrent: <T>(action: () => T) => action(),
  };
}

const flow: CreationFlow = {
  id: 'tpl',
  label: 'Model',
  initialName: 'model',
  fields: [{ kind: 'choice', id: 'kind', label: 'Kind', options: [{ value: 'a', label: 'A' }], default: 'a' }],
  nameProblem: (name) => (name.includes(' ') ? 'No spaces.' : null),
  toRequest: (dir, name) => ({ kind: 'fromTemplate', dir, name, extension: '.xml' }),
};

function service(current: ReturnType<typeof context> | null) {
  return new CreationService({
    workspaceApi: {} as WorkspaceApi,
    uploadsApi: {} as UploadTaskApi,
    currentAuthContext: () => current,
  });
}

describe('Creation public module', () => {
  it('rejects malformed webview messages', () => {
    expect(decodeCreationPanelMessage(null)).toBeNull();
    expect(decodeCreationPanelMessage({ type: 'unknown' })).toBeNull();
    expect(decodeCreationPanelMessage({ type: 'selectFlow' })).toBeNull();
    expect(decodeCreationPanelMessage({ type: 'submit', values: { a: 1 } })).toBeNull();
    expect(decodeCreationPanelMessage({ type: 'submit', name: 'x', values: { a: 'b' } })).toEqual({
      type: 'submit',
      name: 'x',
      values: { a: 'b' },
    });
  });

  it('rejects unknown flows, bad names, and invalid choice values', () => {
    const base = { flowId: 'tpl', name: 'ok', values: { kind: 'a' } };
    expect(validateCreationSubmission([flow], 'd', base)).toMatchObject({ ok: true, targets: ['d/ok.xml'] });
    expect(validateCreationSubmission([flow], 'd', { ...base, flowId: 'nope' })).toMatchObject({ ok: false });
    expect(validateCreationSubmission([flow], 'd', { ...base, name: 'a b' })).toMatchObject({
      ok: false,
      error: 'No spaces.',
    });
    expect(validateCreationSubmission([flow], 'd', { ...base, values: { kind: 'zzz' } })).toMatchObject({
      ok: false,
    });
  });

  it('prepares a valid submission and reports invalid input without throwing', async () => {
    const auth = context(1);
    const svc = service(auth);
    const ok = await svc.prepare({
      flows: [flow],
      dir: 'd',
      submission: { flowId: 'tpl', name: 'ok', values: {} },
      project,
      auth,
    });
    expect(ok).toMatchObject({ kind: 'ready', existingTargets: [] });
    const bad = await svc.prepare({
      flows: [flow],
      dir: 'd',
      submission: { flowId: 'tpl', name: 'a b', values: {} },
      project,
      auth,
    });
    expect(bad).toEqual({ kind: 'invalid', error: 'No spaces.' });
  });

  it('returns staleContext when the session epoch changed or ended', async () => {
    const submission = { flowId: 'tpl', name: 'ok', values: {} };
    const prepared = await service(context(2)).prepare({
      flows: [flow],
      dir: 'd',
      submission,
      project,
      auth: context(1),
    });
    expect(prepared.kind).toBe('staleContext');
    const signedOut = await service(null).prepare({
      flows: [flow],
      dir: 'd',
      submission,
      project,
      auth: context(1),
    });
    expect(signedOut.kind).toBe('staleContext');
    await expect(service(context(2)).loadTemplates(project, context(1))).rejects.toThrow(/previous session/);
  });
});
