// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
import { SessionService } from '../src/core/platform/sessionService.js';
import { ProjectFolder } from '../src/core/workspace/projectFolder.js';
import { StreamState, type WorkspaceState } from '../src/core/workspace/index.js';
import { WorkspaceManager } from '../src/core/workspace/workspaceManager.js';
import { FakePlatform, waitFor } from './fakePlatform.js';
import { testTransport } from './testTransport.js';

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('WorkspaceManager lifecycle ownership, fencing, and metadata validation', () => {
  let platform: FakePlatform;
  let tempRoot: string;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-lifecycle-'));
  });

  afterEach(async () => {
    await platform.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  async function signedIn(): Promise<{ sessions: SessionService; http: PlatformHttp }> {
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    return { sessions, http: new PlatformHttp(sessions, 'client-lifecycle') };
  }

  function makeProjectDir(name: string, projectId: string, projectName: string): string {
    const dir = path.join(tempRoot, name);
    const folder = new ProjectFolder(dir);
    folder.writeIdentity({ origin: platform.origin, projectId, projectName });
    return dir;
  }

  it('handles repeated open idempotently and supports idempotent concurrent close', async () => {
    platform.addProject('proj-a', 'Alpha');
    platform.putFile('proj-a', 'datamimic.xml', '<setup/>');
    const dirA = makeProjectDir('alpha', 'proj-a', 'Alpha');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;
    const states: WorkspaceState['kind'][] = [];

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });
    manager.subscribeState((s) => states.push(s.kind));

    await manager.reconcile([dirA], auth);
    expect(manager.state.kind).toBe('connected');
    const firstActive = manager.active;
    expect(firstActive).not.toBeNull();
    expect(firstActive?.project.projectId).toBe('proj-a');
    await waitFor(() => firstActive?.workspace.streamState === StreamState.LIVE);

    // Repeated reconcile for the same folder is a no-op and keeps the exact same active instance
    await manager.reconcile([dirA], auth);
    expect(manager.active).toBe(firstActive);

    // Concurrent and repeated close calls are idempotent and release the sync claim once
    await Promise.all([manager.close(true), manager.close(true)]);
    await manager.close(true);
    expect(manager.state.kind).toBe('disconnected');
    expect(manager.active).toBeNull();
    expect(states).toEqual(['connecting', 'connected', 'disconnecting', 'disconnected']);

    // Verify claim was released by claiming the folder again
    const claim = new ProjectFolder(dirA).claimForSync();
    claim.close();
  });

  it('fences a stale open when switching projects during async open and releases the stale claim', async () => {
    platform.addProject('proj-a', 'Alpha');
    platform.addProject('proj-b', 'Beta');
    platform.putFile('proj-a', 'a.xml', '<a/>');
    platform.putFile('proj-b', 'b.xml', '<b/>');
    const dirA = makeProjectDir('alpha', 'proj-a', 'Alpha');
    const dirB = makeProjectDir('beta', 'proj-b', 'Beta');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;

    const enteredA = createDeferred();
    const releaseA = createDeferred();
    const connectedIds: string[] = [];

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      beforeActivate: async ({ project }) => {
        if (project.projectId === 'proj-a') {
          enteredA.resolve();
          await releaseA.promise;
        }
      },
    });
    manager.subscribeState((s) => {
      if (s.kind === 'connected') {
        connectedIds.push(s.active.project.projectId);
      }
    });

    const openA = manager.reconcile([dirA], auth);
    await enteredA.promise;
    expect(manager.state.kind).toBe('connecting');

    // Switch to project B while A is still opening
    const openB = manager.reconcile([dirB], auth);
    releaseA.resolve();
    await Promise.all([openA, openB]);

    // Project A must never have published 'connected'; only B is active
    expect(connectedIds).toEqual(['proj-b']);
    expect(manager.state.kind).toBe('connected');
    expect(manager.active?.project.projectId).toBe('proj-b');

    // Stale claim for dirA must have been released
    const claimA = new ProjectFolder(dirA).claimForSync();
    claimA.close();

    await manager.close(true);
  });

  it('fences a stale open when logout occurs during async open', async () => {
    platform.addProject('proj-a', 'Alpha');
    const dirA = makeProjectDir('alpha', 'proj-a', 'Alpha');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;

    const enteredA = createDeferred();
    const releaseA = createDeferred();
    const connectedIds: string[] = [];

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      beforeActivate: async () => {
        enteredA.resolve();
        await releaseA.promise;
      },
    });
    manager.subscribeState((s) => {
      if (s.kind === 'connected') {
        connectedIds.push(s.active.project.projectId);
      }
    });

    const openA = manager.reconcile([dirA], auth);
    await enteredA.promise;

    // Logout while opening
    await sessions.logout();
    const closeTask = manager.close(false);
    releaseA.resolve();
    await Promise.all([openA, closeTask]);

    expect(connectedIds).toEqual([]);
    expect(manager.state.kind).toBe('disconnected');

    // Claim for dirA must have been released
    const claimA = new ProjectFolder(dirA).claimForSync();
    claimA.close();
  });

  it('transitions to failed when the folder claim is already held by another owner', async () => {
    platform.addProject('proj-busy', 'Busy');
    const dirBusy = makeProjectDir('busy', 'proj-busy', 'Busy');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    const externalClaim = new ProjectFolder(dirBusy).claimForSync();
    try {
      await manager.reconcile([dirBusy], auth);
      expect(manager.state.kind).toBe('failed');
      if (manager.state.kind === 'failed') {
        expect(manager.state.reason).toContain('already being synced');
      }
      expect(manager.active).toBeNull();
    } finally {
      externalClaim.close();
    }
  });

  it('rejects corrupt stored folder identity and corrupt state.json without silently overwriting them', async () => {
    platform.addProject('proj-corrupt', 'Corrupt');
    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    // 1. Corrupt workspace.json must fail reconcile and stay intact on disk
    const badIdDir = path.join(tempRoot, 'bad-identity');
    const badIdMeta = path.join(badIdDir, '.datamimic');
    fs.mkdirSync(badIdMeta, { recursive: true });
    const corruptContent = '{"origin": 123, "project_id": ""}';
    fs.writeFileSync(path.join(badIdMeta, 'workspace.json'), corruptContent, 'utf8');

    await manager.reconcile([badIdDir], auth);
    expect(manager.state.kind).toBe('failed');
    expect(fs.readFileSync(path.join(badIdMeta, 'workspace.json'), 'utf8')).toBe(corruptContent);

    // initializeIdentity must also refuse to overwrite an invalid identity
    expect(() =>
      new ProjectFolder(badIdDir).initializeIdentity({
        origin: platform.origin,
        projectId: 'proj-corrupt',
        projectName: 'Corrupt',
      }),
    ).toThrow(/invalid DATAMIMIC identity/i);
    expect(fs.readFileSync(path.join(badIdMeta, 'workspace.json'), 'utf8')).toBe(corruptContent);

    // 2. Valid identity + corrupt state.json must fail reconcile clearly
    const badStateDir = makeProjectDir('bad-state', 'proj-corrupt', 'Corrupt');
    fs.writeFileSync(path.join(badStateDir, '.datamimic', 'state.json'), '{"files": {"a.xml": {"etag": 99}}}', 'utf8');

    await manager.reconcile([badStateDir], auth);
    expect(manager.state.kind).toBe('failed');
    if (manager.state.kind === 'failed') {
      expect(manager.state.reason).toContain('etag');
    }
  });

  it('prepares a project folder via initial sync and refreshes in place when already active', async () => {
    platform.addProject('proj-prep', 'Prep');
    platform.putFile('proj-prep', 'datamimic.xml', '<setup/>');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;
    const baseDir = path.join(tempRoot, 'projects-base');

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    const prepared = await manager.prepareProjectFolder(baseDir, { id: 'proj-prep', name: 'Prep' }, auth);
    expect(prepared.alreadyActive).toBe(false);
    expect(fs.readFileSync(path.join(prepared.targetDir, 'datamimic.xml'), 'utf8')).toBe('<setup/>');

    // Now activate the prepared folder
    await manager.reconcile([prepared.targetDir], auth);
    expect(manager.state.kind).toBe('connected');

    // Preparing the same project again detects it is already active and syncs in place
    platform.putFile('proj-prep', 'datamimic.xml', '<setup count="2"/>');
    const second = await manager.prepareProjectFolder(baseDir, { id: 'proj-prep', name: 'Prep' }, auth);
    expect(second.alreadyActive).toBe(true);
    expect(fs.readFileSync(path.join(prepared.targetDir, 'datamimic.xml'), 'utf8')).toBe('<setup count="2"/>');

    await manager.close(true);
  });

  it('marks project files read-only and skips edit locks when user lacks file.edit role', async () => {
    platform.addProject('proj-ro', 'ReadOnlyProj');
    platform.putFile('proj-ro', 'datamimic.xml', '<setup/>');
    platform.projectActions.set('proj-ro', { 'project.view': true, 'file.edit': false });

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;
    const baseDir = path.join(tempRoot, 'projects-ro');

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    const prepared = await manager.prepareProjectFolder(baseDir, { id: 'proj-ro', name: 'ReadOnlyProj' }, auth);
    await manager.reconcile([prepared.targetDir], auth);
    expect(manager.state.kind).toBe('connected');

    const active = manager.active!;
    active.workspace.applyFileEvent({ kind: 'visible', path: 'datamimic.xml' });
    const fileState = active.workspace.getFileState('datamimic.xml');
    expect(fileState.readOnly).toBe(true);
    expect(fileState.readOnlyReason).toBe('role');
    expect(fileState.projectRole).toBe('viewer');
    expect(fileState.lockHeld).toBe(false);
    expect(fileState.access.kind).not.toBe('mine');
    expect(fileState.access.kind).not.toBe('acquiring');

    // Grant edit role and refresh -> file becomes editable
    platform.projectActions.set('proj-ro', { 'project.view': true, 'file.edit': true });
    await active.workspace.syncNow();
    const updatedState = active.workspace.getFileState('datamimic.xml');
    expect(updatedState.readOnly).toBe(false);
    expect(updatedState.readOnlyReason).toBeUndefined();

    await manager.close(true);
  });

  it('isolates throwing state and update listeners without breaking lifecycle transitions', async () => {
    platform.addProject('proj-iso', 'Isolated');
    platform.putFile('proj-iso', 'datamimic.xml', '<setup/>');
    const dir = makeProjectDir('isolated', 'proj-iso', 'Isolated');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;
    const logs: string[] = [];
    const observedStates: WorkspaceState['kind'][] = [];
    const observedUpdates: string[] = [];

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      log: (msg) => logs.push(msg),
    });

    manager.subscribeState(() => {
      throw new Error('state listener boom');
    });
    manager.subscribeState((state) => {
      observedStates.push(state.kind);
    });

    manager.subscribeUpdates(() => {
      throw new Error('update listener boom');
    });
    manager.subscribeUpdates(({ update }) => {
      observedUpdates.push(update.kind);
    });

    await manager.reconcile([dir], auth);
    expect(manager.state.kind).toBe('connected');
    expect(observedStates).toEqual(['connecting', 'connected']);
    await waitFor(() => observedUpdates.length > 0);
    expect(logs.some((m) => m.includes('Workspace state listener failed: state listener boom'))).toBe(true);
    expect(logs.some((m) => m.includes('Workspace update listener failed: update listener boom'))).toBe(true);

    await manager.close(true);
    expect(manager.state.kind).toBe('disconnected');
    expect(observedStates).toEqual(['connecting', 'connected', 'disconnecting', 'disconnected']);
  });

  it('skips listeners unsubscribed during dispatch and isolates non-Error throws and logger failures', async () => {
    platform.addProject('proj-unsub', 'UnsubProj');
    platform.putFile('proj-unsub', 'datamimic.xml', '<setup/>');
    const dir = makeProjectDir('unsub', 'proj-unsub', 'UnsubProj');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;
    const callsB: WorkspaceState['kind'][] = [];
    const callsC: WorkspaceState['kind'][] = [];

    const manager = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      log: () => {
        throw new Error('logger boom');
      },
    });

    let unsubB: (() => void) | null = null;
    manager.subscribeState(() => {
      unsubB?.();
      throw 'non-error failure';
    });
    unsubB = manager.subscribeState((state) => {
      callsB.push(state.kind);
    });
    manager.subscribeState((state) => {
      callsC.push(state.kind);
    });

    await manager.reconcile([dir], auth);
    expect(manager.state.kind).toBe('connected');
    expect(callsB).toEqual([]);
    expect(callsC).toEqual(['connecting', 'connected']);

    await manager.close(true);
    expect(manager.state.kind).toBe('disconnected');
    expect(callsC).toEqual(['connecting', 'connected', 'disconnecting', 'disconnected']);
  });

  it('releases the sync claim on shutdown timeout and blocks stale session work while the folder is reused', async () => {
    platform.addProject('proj-timeout', 'TimeoutProj');
    platform.putFile('proj-timeout', 'datamimic.xml', '<setup/>');
    const dir = makeProjectDir('timeout', 'proj-timeout', 'TimeoutProj');

    const { sessions, http } = await signedIn();
    const auth = sessions.currentContext()!;

    const manager1 = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
      shutdownTimeoutMs: 25,
    });

    await manager1.reconcile([dir], auth);
    const oldActive = manager1.active!;
    await waitFor(() => oldActive.workspace.streamState === StreamState.LIVE);

    // Close manager1 with a short timeout; claim must be released and old session must reject further work
    await manager1.close(true);
    expect(manager1.state.kind).toBe('disconnected');

    const staleFlush = await oldActive.workspace.flush();
    expect(staleFlush.kind).toBe('blocked');
    if (staleFlush.kind === 'blocked') {
      expect(staleFlush.issues[0]?.kind).toBe('staleContext');
    }

    // Folder is immediately reusable by a new manager
    const manager2 = new WorkspaceManager({
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });
    await manager2.reconcile([dir], auth);
    expect(manager2.state.kind).toBe('connected');
    await manager2.close(true);
  });
});
