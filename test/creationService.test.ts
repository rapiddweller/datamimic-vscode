// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import {
  UploadFailedError,
  createCreationService,
  decodeCreationPanelMessage,
  validateCreationSubmission,
  type CreationFlow,
  type CreationService,
} from '../src/core/creation/index.js';
import { CancellationError, createProjectRef, PlatformOrigin, SessionExpiredException } from '../src/core/platform/index.js';
import {
  UploadFileType,
  type UploadStatus,
  type WorkspaceCreationPort,
  type WorkspaceSyncPort,
} from '../src/core/workspace/index.js';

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
  return createCreationService({
    creationPort: {} as WorkspaceCreationPort,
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

/** Any readable file serves as the upload source. */
const uploadFlow: CreationFlow = {
  ...flow,
  id: 'up',
  toRequest: (dir, name) => ({
    kind: 'fromUpload',
    dir,
    name,
    source: __filename,
    type: UploadFileType.JSON_MODEL,
    customFields: {},
    targets: [`${dir}/${name}.xml`],
    folders: [],
  }),
};

function harness(uploadStatus: () => UploadStatus = () => ({ kind: 'succeeded', paths: ['d/ok.xml'] })) {
  const calls = { create: 0, upload: 0, pull: 0 };
  let current: ReturnType<typeof context> | null = context(1);
  const boundEpochs: number[] = [];
  const creationPort: WorkspaceCreationPort = {
    forContext: (auth) => {
      boundEpochs.push(auth.epoch);
      return creationPort;
    },
    listTemplates: async () => [],
    listRemoteFilePaths: async () => [],
    createFromTemplate: async () => {
      calls.create += 1;
      return 'd/ok.xml';
    },
    startUploadTask: async () => {
      calls.upload += 1;
      return 'task-1';
    },
    uploadTaskStatus: async () => uploadStatus(),
  };
  const workspace: WorkspaceSyncPort = {
    project,
    projectId: project.projectId,
    refreshAndSync: async () => {
      calls.pull += 1;
    },
    isFileSynced: () => true,
    paths: {
      root: '/local',
      resolve: (p: string) => `/local/${p}`,
      pathOf: () => null,
      syncedFile: () => null,
    },
  };
  const svc = createCreationService({ creationPort, currentAuthContext: () => current });
  const signIn = (next: ReturnType<typeof context> | null) => {
    current = next;
  };
  return { calls, svc, workspace, auth: context(1), signIn, boundEpochs };
}

async function prepare(svc: CreationService, selected: CreationFlow = flow) {
  const result = await svc.prepare({
    flows: [selected],
    dir: 'd',
    submission: { flowId: selected.id, name: 'ok', values: {} },
    project,
    auth: context(1),
  });
  if (result.kind !== 'ready') {
    throw new Error(`Expected a ready creation, got ${result.kind}.`);
  }
  return result.prepared;
}

describe('Creation execution', () => {
  it('creates the file and pulls it once', async () => {
    const { svc, workspace, auth, calls } = harness();
    const result = await svc.execute({ prepared: await prepare(svc), workspace, auth });
    expect(result).toEqual({
      kind: 'created',
      paths: ['d/ok.xml'],
      files: [{ path: 'd/ok.xml', local: '/local/d/ok.xml' }],
    });
    expect(calls).toEqual({ create: 1, upload: 0, pull: 1 });
  });

  it('creates once for repeated and concurrent execution', async () => {
    const { svc, workspace, auth, calls } = harness();
    const prepared = await prepare(svc);
    const first = svc.execute({ prepared, workspace, auth });
    await expect(svc.execute({ prepared, workspace, auth })).rejects.toThrow(/already used/);
    await first;
    await expect(svc.execute({ prepared, workspace, auth })).rejects.toThrow(/already used/);
    expect(calls.create).toBe(1);
  });

  it('rejects a token from another service', async () => {
    const issuer = harness();
    const other = harness();
    const prepared = await prepare(issuer.svc);
    await expect(
      other.svc.execute({ prepared, workspace: other.workspace, auth: other.auth }),
    ).rejects.toThrow(/not issued/);
    expect(other.calls.create).toBe(0);
  });

  it('creates nothing for another project, a new session, or no session', async () => {
    const { svc, workspace, auth, calls, signIn } = harness();
    const elsewhere = { ...workspace, project: createProjectRef(origin, 'p2') };
    expect(await svc.execute({ prepared: await prepare(svc), workspace: elsewhere, auth })).toMatchObject({
      kind: 'staleContext',
    });
    for (const next of [context(2), null]) {
      signIn(context(1));
      const prepared = await prepare(svc);
      signIn(next);
      expect(await svc.execute({ prepared, workspace, auth })).toMatchObject({ kind: 'staleContext' });
    }
    expect(calls.create).toBe(0);
  });

  it('reports the task ID of a running upload and does not upload again', async () => {
    const { svc, workspace, auth, calls } = harness(() => ({ kind: 'running' }));
    const prepared = await prepare(svc, uploadFlow);
    const input = { prepared, workspace, auth, pollIntervalMs: 1, deadlineMs: 5 };
    expect(await svc.execute(input)).toEqual({ kind: 'stillRunning', taskId: 'task-1' });
    await expect(svc.execute(input)).rejects.toThrow(/already used/);
    expect(calls).toEqual({ create: 0, upload: 1, pull: 0 });
  });

  it('passes on upload failure and cancellation', async () => {
    const failing = harness(() => ({ kind: 'failed', message: 'bad source' }));
    await expect(
      failing.svc.execute({
        prepared: await prepare(failing.svc, uploadFlow),
        workspace: failing.workspace,
        auth: failing.auth,
        pollIntervalMs: 1,
      }),
    ).rejects.toBeInstanceOf(UploadFailedError);

    const cancelled = harness();
    await expect(
      cancelled.svc.execute({
        prepared: await prepare(cancelled.svc, uploadFlow),
        workspace: cancelled.workspace,
        auth: cancelled.auth,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toBeInstanceOf(CancellationError);
    expect(cancelled.calls.pull).toBe(0);
  });

  it('reports a stale session when the user signs in again during an upload', async () => {
    const h = harness(() => {
      h.signIn(context(2));
      throw new SessionExpiredException();
    });
    const result = await h.svc.execute({
      prepared: await prepare(h.svc, uploadFlow),
      workspace: h.workspace,
      auth: h.auth,
      pollIntervalMs: 1,
    });
    expect(result).toMatchObject({ kind: 'staleContext' });
    expect(h.boundEpochs).toEqual([1]);
  });

  it('does not pull the files when the session changes after the platform created them', async () => {
    const h = harness(() => {
      h.signIn(context(2));
      return { kind: 'succeeded', paths: ['d/ok.xml'] };
    });
    const result = await h.svc.execute({
      prepared: await prepare(h.svc, uploadFlow),
      workspace: h.workspace,
      auth: h.auth,
      pollIntervalMs: 1,
    });
    expect(result).toMatchObject({ kind: 'staleContext' });
    expect(h.calls.pull).toBe(0);
  });

  it('does not return templates that arrive after the session changed', async () => {
    const h = harness();
    const loading = h.svc.loadTemplates(project, h.auth);
    h.signIn(context(2));
    await expect(loading).rejects.toThrow(/previous session/);
  });
});
