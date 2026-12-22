// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { artifactSaveTarget, artifactTarget } from '../src/core/generation/artifactTarget.js';
import { GenerationApi, isValidArtifactPath } from '../src/core/generation/generationApi.js';
import { GenerationRun } from '../src/core/generation/generationRun.js';
import { GenerationRunRegistry } from '../src/core/generation/runRegistry.js';
import { GenerationService } from '../src/core/generation/generationService.js';
import { type RunRef, decodeGenerationPanelMessage, decodeOperatePanelMessage } from '../src/core/generation/index.js';
import { startGeneration } from '../src/core/generation/startGeneration.js';
import { createProjectRef } from '../src/core/platform/index.js';
import { OPERATE_FORMATS, OperateRequest, operateCommand, operateFormatOf, renderOperateResponse } from '../src/core/generation/operateRequest.js';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
import { SessionService } from '../src/core/platform/sessionService.js';
import { LocksApi } from '../src/core/workspace/locksApi.js';
import { ProjectFolder } from '../src/core/workspace/projectFolder.js';
import { WorkspaceApi } from '../src/core/workspace/workspaceApi.js';
import { WorkspaceSession } from '../src/core/workspace/workspaceSession.js';
import { FakePlatform } from './fakePlatform.js';
import { createGenerationService } from '../src/core/generation/index.js';
import {
  buildNativeOAuthRedirectUri,
  createPkcePair,
  exchangeOAuthCode,
  registerOAuthClient,
} from '../src/core/platform/index.js';
import { testTransport } from './testTransport.js';

describe('Generation runs, history, nested artifacts, task comments, and Operate API', () => {
  let platform: FakePlatform;
  let tempRoot: string;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-gen-'));
  });

  afterEach(async () => {
    await platform.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('dispatches, observes logs/previews/nested artifacts, edits comments, stops tasks, and downloads safely', async () => {
    platform.addProject('p-gen', 'Billing');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const api = new GenerationApi(new PlatformHttp(sessions, 'gen-client'));

    const dispatch = await api.dispatch('p-gen', 'standard');
    const run = new GenerationRun(api, 'p-gen', dispatch.taskId);
    run.awaitVisibility();

    const snap1 = await run.refresh();
    expect(snap1.status).toBe('RUNNING');
    expect(snap1.active).toBe(true);
    expect(snap1.log).toContain('Starting generation');

    // Finish task on platform with previews and nested artifacts
    const fakeTask = platform.tasks.get(dispatch.taskId)!;
    fakeTask.status = 'SUCCESS';
    fakeTask.log += 'Done!\n';
    fakeTask.logCompleted = true;
    fakeTask.previews = [
      {
        extension: 'csv',
        name: 'customers.csv',
        code: {
          columns: [{ name: 'ID', selector: 'id' }, { name: 'Name', selector: 'name' }],
          rowData: [{ id: 1, name: 'Alice' }],
        },
      },
      {
        extension: 'json',
        name: 'nested.json',
        code: [{ id: 1, meta: { active: true } }],
      },
      {
        extension: 'xml',
        name: 'order.xml',
        code: '<order id="1"/>',
      },
    ];
    fakeTask.artifacts.set('xml/order 1.xml', { content: Buffer.from('<order id="1"/>'), size: '15 B' });

    const snap2 = await run.refresh();
    expect(snap2.status).toBe('SUCCESS');
    expect(snap2.active).toBe(false);
    expect(snap2.needsRefresh).toBe(false);
    expect(snap2.previews).toHaveLength(3);
    expect(snap2.previews[0].kind).toBe('table');
    expect(snap2.previews[1].kind).toBe('text');
    expect(snap2.previews[2].kind).toBe('text');

    const artifacts = await api.artifacts('p-gen', dispatch.taskId);
    expect(artifacts).toEqual([{ path: 'xml/order 1.xml', size: '15 B' }]);

    // Download nested artifact & ZIP
    const chunks: Buffer[] = [];
    const out = new PassThrough();
    out.on('data', (c: Buffer) => chunks.push(c));
    await api.downloadArtifact('p-gen', dispatch.taskId, 'xml/order 1.xml', out);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('<order id="1"/>');

    const zipChunks: Buffer[] = [];
    const zipOut = new PassThrough();
    zipOut.on('data', (c: Buffer) => zipChunks.push(c));
    await api.downloadArtifacts('p-gen', dispatch.taskId, zipOut);
    expect(Buffer.concat(zipChunks).toString('utf8')).toContain('fake-zip');

    // Update & clear task comment
    const updated = await api.updateComment('p-gen', dispatch.taskId, '  Ready for QA  ');
    expect(updated.text).toBe('Ready for QA');
    expect(updated.updatedBy).toBe(platform.validEmail);

    const history = await api.history('p-gen', 1);
    expect(history.tasks[0].comment.text).toBe('Ready for QA');

    const cleared = await api.updateComment('p-gen', dispatch.taskId, '   ');
    expect(cleared.text).toBeNull();
    expect(cleared.updatedBy).toBe(platform.validEmail);

    // Cancel another running task
    const run2 = await api.dispatch('p-gen', 'infinite');
    await api.stop(run2.taskId);
    const obs = await api.observe('p-gen', run2.taskId);
    expect(obs).toEqual({ kind: 'known', status: 'CANCELLED' });
    run.close();
  });

  it('validates artifact paths and blocks symlink escapes when saving nested artifacts', async () => {
    expect(isValidArtifactPath('xml/order.xml')).toBe(true);
    expect(isValidArtifactPath('a/b/c.json')).toBe(true);
    expect(isValidArtifactPath('../escape.xml')).toBe(false);
    expect(isValidArtifactPath('xml\\order.xml')).toBe(false);
    expect(isValidArtifactPath('xml//order.xml')).toBe(false);
    expect(isValidArtifactPath('xml/\u0007bell.xml')).toBe(false);
    expect(isValidArtifactPath(Array(33).fill('a').join('/'))).toBe(false);

    const safeDir = path.join(tempRoot, 'downloads');
    const outsideDir = path.join(tempRoot, 'outside');
    fs.mkdirSync(safeDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(safeDir, 'escape'));

    expect(artifactTarget(safeDir, 'xml/order.xml')).toBe(path.join(safeDir, 'xml', 'order.xml'));
    expect(() => artifactTarget(safeDir, 'escape/order.xml')).toThrow(/outside the chosen folder/);

    const existing = path.join(safeDir, 'existing.xml');
    fs.writeFileSync(existing, 'old');
    expect(await artifactSaveTarget(safeDir, 'existing.xml', () => false)).toBeNull();
    expect(await artifactSaveTarget(safeDir, 'existing.xml', () => true)).toBe(existing);
  });

  it('builds Operate API commands, validates rows, never writes tokens, and runs Operate calls', async () => {
    const xmlFmt = operateFormatOf('xml/order.xml');
    const jsonFmt = operateFormatOf('data/user.json');
    expect(xmlFmt?.pathKind).toBe('XPath');
    expect(jsonFmt?.pathKind).toBe('JSONPath');
    expect(operateFormatOf('data/customers.csv')).toBeNull();

    const setXml = OPERATE_FORMATS.xml.operations.find((o) => o.name === 'set')!;
    const delXml = OPERATE_FORMATS.xml.operations.find((o) => o.name === 'delete')!;
    expect(operateCommand(setXml, '/order/status', "'PAID'")).toBe("set(/order/status, 'PAID')");
    expect(operateCommand(delXml, '/order/debug', 'ignored')).toBe('delete(/order/debug)');
    expect(() => operateCommand(setXml, '/a,b', "'x'")).toThrow(/comma/);
    expect(() => operateCommand(setXml, '/a', '')).toThrow(/Enter a value/);

    const req = new OperateRequest('xml/order.xml', 'warn', [
      { id: 'case_1', operations: ["set(/order/status, 'PAID')"] },
    ]);
    expect(req.problems()).toEqual([]);
    expect(req.scriptProblems()).toEqual([]);

    const script = req.script('https://dm.example.com', 'proj-1', 'latest');
    expect(script).toContain("export DATAMIMIC_URL='https://dm.example.com'");
    expect(script).toContain("export TASK_ID='latest'");
    expect(script).toContain('Authorization: Bearer $PROJECT_TOKEN');
    expect(script).toContain('> case_1.xml');

    // Reserved & duplicate row IDs rejected for script generation
    const badReq = new OperateRequest('xml/order.xml', 'error', [
      { id: 'request', operations: [] },
      { id: 'Case_1', operations: [] },
      { id: 'case_1', operations: [] },
    ]);
    expect(badReq.scriptProblems().length).toBeGreaterThanOrEqual(2);

    // Execute Operate call via IDE session
    platform.addProject('p-op', 'Op');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const api = new GenerationApi(new PlatformHttp(sessions, 'op-client'));
    const result = await api.operate('p-op', 'latest', req.body());
    const rendered = renderOperateResponse(result);
    expect(rendered).toContain('Task: task-latest');
    expect(rendered).toContain('All operations applied.');
    expect(rendered).toContain('<ok/>');
  });

  it('does not poll a run with the credentials of a later sign-in', async () => {
    platform.addProject('p-switch', 'Switch');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    const signIn = () => sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    await signIn();
    const transport = testTransport(sessions, 'switch-client');
    const service = createGenerationService({ transport, pollIntervalMs: 60_000 });
    const { taskId } = await new GenerationApi(transport.http).dispatch('p-switch', 'standard');
    const run = service.observe({
      project: createProjectRef(platform.origin, 'p-switch'),
      taskId,
      auth: sessions.currentContext()!,
    });
    let ended = 0;
    run.subscribe(() => {}, () => (ended += 1));
    await run.refreshNow();

    await signIn();

    await expect(run.refreshNow()).rejects.toThrow(/closed/);
    expect(ended).toBe(1);
    expect(service.activeObservedRunCount).toBe(0);
    service.dispose();
  });

  it('keeps observing a run across a token refresh', async () => {
    platform.addProject('p-refresh', 'Refresh');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    const redirectUri = buildNativeOAuthRedirectUri(platform.origin, 'vscode://rapiddweller.datamimic/oauth');
    const clientId = await registerOAuthClient(platform.origin, redirectUri);
    const pkce = createPkcePair();
    const code = platform.issueOAuthCode(clientId, redirectUri, pkce.challenge);
    await sessions.loginWithOAuth(
      platform.origin,
      await exchangeOAuthCode({ origin: platform.origin, clientId, code, redirectUri, codeVerifier: pkce.verifier }),
    );
    const transport = testTransport(sessions, 'refresh-client');
    const service = createGenerationService({ transport, pollIntervalMs: 60_000 });
    const { taskId } = await new GenerationApi(transport.http).dispatch('p-refresh', 'standard');
    const run = service.observe({
      project: createProjectRef(platform.origin, 'p-refresh'),
      taskId,
      auth: sessions.currentContext()!,
    });
    let ended = 0;
    run.subscribe(() => {}, () => (ended += 1));
    await run.refreshNow();
    const before = sessions.current();

    platform.activeOAuthTokens.clear();
    await run.refreshNow();

    expect(sessions.current()).not.toBe(before);
    expect(ended).toBe(0);
    expect(service.activeObservedRunCount).toBe(1);
    service.dispose();
  });

  it('reports an accepted run as unobserved when the session changes during dispatch', async () => {
    let current = true;
    const auth = {
      epoch: 1,
      origin: platform.origin,
      isCurrent: () => current,
      assertCurrent: () => {},
      runIfCurrent: <T>(action: () => T) => action(),
    };
    const boundContexts: unknown[] = [];
    const api = {
      forContext: (context: unknown) => {
        boundContexts.push(context);
        return api;
      },
      boundTo: () => api,
      dispatch: async () => {
        current = false;
        return { taskId: 'task-1' };
      },
    } as unknown as GenerationApi;

    const result = await startGeneration({
      workspace: {
        project: createProjectRef(platform.origin, 'p-late'),
        flush: async () => ({ kind: 'synchronized' }),
      } as unknown as WorkspaceSession,
      auth,
      taskType: 'standard',
      api,
      runs: new GenerationRunRegistry({ api }),
      currentAuthContext: () => auth,
    });

    expect(result).toMatchObject({ kind: 'startedUnobserved', taskId: 'task-1' });
    expect(boundContexts[0]).toBe(auth);
  });

  it('enforces explicit save/sync precondition before generation dispatch (success, failed save, sync error, override, cancel, stale context)', async () => {
    platform.addProject('p-pre', 'Precondition');
    platform.putFile('p-pre', 'datamimic.xml', '<setup/>');

    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'pre-client');
    const api = new GenerationApi(http);
    const runs = new GenerationRunRegistry({ api });
    const folder = new ProjectFolder(path.join(tempRoot, 'pre-folder'));
    const workspace = new WorkspaceSession({
      projectId: 'p-pre',
      folder,
      workspace: new WorkspaceApi(http),
      locksApi: new LocksApi(http),
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    try {
      const auth = sessions.currentContext()!;

      // 1. Successful flush dispatches exactly once
      const ok = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => sessions.currentContext(),
        editorSaver: { saveDirtyDocuments: async () => ({ savedPaths: [], failed: [] }) },
      });
      expect(ok.kind).toBe('started');
      expect(platform.tasks.size).toBe(1);

      // 2. Failed editor save blocks normal start (no dispatch without override)
      const saveBlocked = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => sessions.currentContext(),
        editorSaver: {
          saveDirtyDocuments: async () => ({
            savedPaths: [],
            failed: [{ path: 'datamimic.xml', reason: 'disk full' }],
          }),
        },
      });
      expect(saveBlocked.kind).toBe('blocked');
      if (saveBlocked.kind === 'blocked') {
        expect(saveBlocked.overridable).toBe(true);
        expect(saveBlocked.issues.some((i) => i.kind === 'saveFailed' && i.path === 'datamimic.xml')).toBe(true);
      }
      expect(platform.tasks.size).toBe(1);

      // 3. Failed sync (malformed tree payload) blocks flush and never reports synchronized
      const badFolder = new ProjectFolder(path.join(tempRoot, 'pre-bad-sync'));
      const badWorkspace = new WorkspaceSession({
        projectId: 'p-pre',
        folder: badFolder,
        workspace: new WorkspaceApi(http),
        locksApi: new LocksApi(http),
        transport: testTransport(sessions, http.clientBindingId),
        editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      });
      platform.overrideTreePayload = { project_id: 'p-pre', revision: '1', entries: 'broken' };
      try {
        const syncBlocked = await badWorkspace.flush();
        expect(syncBlocked.kind).toBe('blocked');
        if (syncBlocked.kind === 'blocked') {
          expect(syncBlocked.issues.some((i) => i.kind === 'syncFailed')).toBe(true);
        }
      } finally {
        platform.overrideTreePayload = undefined;
        await badWorkspace.beginShutdown(true);
      }

      // 4. User cancellation on overridable blocker does not dispatch
      const cancelled = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => sessions.currentContext(),
        editorSaver: {
          saveDirtyDocuments: async () => ({
            savedPaths: [],
            failed: [{ path: 'datamimic.xml', reason: 'read-only' }],
          }),
        },
        confirmOverride: async () => 'cancel',
      });
      expect(cancelled).toEqual({ kind: 'cancelled' });
      expect(platform.tasks.size).toBe(1);

      // 5. Explicit user override dispatches once
      const overridden = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => sessions.currentContext(),
        editorSaver: {
          saveDirtyDocuments: async () => ({
            savedPaths: [],
            failed: [{ path: 'datamimic.xml', reason: 'read-only' }],
          }),
        },
        confirmOverride: async () => 'proceed',
      });
      expect(overridden.kind).toBe('started');
      expect(platform.tasks.size).toBe(2);

      // 6. Context change between flush and dispatch blocks and cannot be overridden
      let ctx = sessions.currentContext();
      const staleBetween = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => ctx,
        editorSaver: {
          saveDirtyDocuments: async () => {
            ctx = null;
            return { savedPaths: [], failed: [] };
          },
        },
        confirmOverride: async () => 'proceed',
      });
      expect(staleBetween.kind).toBe('blocked');
      if (staleBetween.kind === 'blocked') {
        expect(staleBetween.overridable).toBe(false);
        expect(staleBetween.issues.some((i) => i.kind === 'staleContext')).toBe(true);
      }
      expect(platform.tasks.size).toBe(2);

      // 7. Closed workspace flush produces non-overridable staleContext
      await workspace.beginShutdown(true);
      const closedResult = await startGeneration({
        workspace,
        auth,
        taskType: 'standard',
        api,
        runs,
        currentAuthContext: () => sessions.currentContext(),
        confirmOverride: async () => 'proceed',
      });
      expect(closedResult.kind).toBe('blocked');
      if (closedResult.kind === 'blocked') {
        expect(closedResult.overridable).toBe(false);
        expect(closedResult.issues.some((i) => i.kind === 'staleContext')).toBe(true);
      }
      expect(platform.tasks.size).toBe(2);
    } finally {
      runs.dispose();
      await workspace.beginShutdown(true);
    }
  });

  it('binds GenerationService actions to original RunRef/session, rejects stale sessions, and validates webview messages', async () => {
    platform.addProject('p-a', 'Project A');
    platform.addProject('p-b', 'Project B');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'svc-client');
    const service = new GenerationService({
      transport: testTransport(sessions, 'svc-client'),
    });

    try {
      const auth1 = sessions.currentContext()!;
      const api = new GenerationApi(http);
      const dispatch = await api.dispatch('p-a', 'standard');
      const refA: RunRef = {
        project: createProjectRef(platform.origin, 'p-a'),
        taskId: dispatch.taskId,
        auth: auth1,
      };

      // Comment & Operate succeed while bound to original valid session
      const updated = await service.updateComment(refA, 'Bound to Project A');
      expect(updated.text).toBe('Bound to Project A');
      const opReq = new OperateRequest('xml/order.xml', 'warn', [
        { id: 'case_1', operations: ["set(/order/status, 'OK')"] },
      ]);
      const opRes = await service.operate(refA, 'task', opReq.body());
      expect(opRes.task_id).toBe(dispatch.taskId);

      // Comment length validation rejects > 500 characters without mutating
      await expect(service.updateComment(refA, 'x'.repeat(501))).rejects.toThrow(/at most 500/);

      // Re-login creates a new session epoch -> stale RunRef actions are rejected, never retargeted
      await sessions.logout();
      await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
      expect(sessions.currentContext()!.epoch).not.toBe(auth1.epoch);

      await expect(service.updateComment(refA, 'Stale write')).rejects.toThrow(/previous session/);
      await expect(service.artifacts(refA)).rejects.toThrow(/previous session/);
      await expect(service.operate(refA, 'task', opReq.body())).rejects.toThrow(/previous session/);
      await expect(service.stop(refA)).rejects.toThrow(/previous session/);

      // Original comment was not mutated by stale call
      const freshHistory = await service.history(createProjectRef(platform.origin, 'p-a'), sessions.currentContext()!, 1);
      expect(freshHistory.tasks[0].comment.text).toBe('Bound to Project A');

      // Malformed webview messages decode to null without throwing or mutating
      expect(decodeGenerationPanelMessage(null)).toBeNull();
      expect(decodeGenerationPanelMessage({ type: 'unknown' })).toBeNull();
      expect(decodeGenerationPanelMessage({ type: 'saveComment', text: 42 })).toBeNull();
      expect(decodeGenerationPanelMessage({ type: 'saveArtifact', artifactPath: '../escape.xml', openAfter: true })).toBeNull();
      expect(decodeGenerationPanelMessage({ type: 'operate', artifactPath: 'a\\b.xml' })).toBeNull();
      expect(decodeGenerationPanelMessage({ type: 'saveComment', text: 'hi' })).toEqual({ type: 'saveComment', text: 'hi' });

      expect(decodeOperatePanelMessage(null)).toBeNull();
      expect(decodeOperatePanelMessage({ type: 'runNow', taskRef: 'latest', action: 'bogus', rows: [] })).toBeNull();
      expect(decodeOperatePanelMessage({ type: 'runNow', taskRef: 'latest', action: 'warn', rows: [{ id: 1, operations: [] }] })).toBeNull();
      expect(decodeOperatePanelMessage({ type: 'buildCommand', rowIndex: -1, opName: 'set', opPath: '/a', opValue: '1' })).toBeNull();
      expect(
        decodeOperatePanelMessage({
          type: 'runNow',
          taskRef: 'latest',
          action: 'error',
          rows: [{ id: 'case_1', operations: ['delete(/a)'] }],
        }),
      ).toEqual({
        type: 'runNow',
        taskRef: 'latest',
        action: 'error',
        rows: [{ id: 'case_1', operations: ['delete(/a)'] }],
      });
    } finally {
      service.dispose();
    }
  });
});
