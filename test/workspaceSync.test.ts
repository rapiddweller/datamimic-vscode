// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlatformHttp } from '../src/core/platformHttp.js';
import { SessionService } from '../src/core/sessionService.js';
import { LatestResult } from '../src/core/workspace/latestResult.js';
import { LocksApi } from '../src/core/workspace/locksApi.js';
import {
  FolderInUseError,
  ProjectFolder,
  sha256,
} from '../src/core/workspace/projectFolder.js';
import { SyncStep, reconcile } from '../src/core/workspace/projectSync.js';
import { WorkspaceApi } from '../src/core/workspace/workspaceApi.js';
import { StreamState, WorkspaceEventStream } from '../src/core/workspace/workspaceEvents.js';
import { WorkspaceSession } from '../src/core/workspace/workspaceSession.js';
import { FakePlatform, waitFor } from './fakePlatform.js';

describe('Workspace folder, three-way sync, locks, and live event stream', () => {
  let platform: FakePlatform;
  let tempRoot: string;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-sync-'));
  });

  afterEach(async () => {
    await platform.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  async function signedInSession(): Promise<{ sessions: SessionService; http: PlatformHttp }> {
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    return { sessions, http: new PlatformHttp(sessions, 'client-a') };
  }

  it('implements the complete three-way reconcile table', () => {
    const bases = new Map([
      ['unchanged.xml', { etag: 'e1', sha256: 's1' }],
      ['local_edit.xml', { etag: 'e1', sha256: 's1' }],
      ['remote_edit.xml', { etag: 'e1', sha256: 's1' }],
      ['both_edit.xml', { etag: 'e1', sha256: 's1' }],
      ['missing_local.xml', { etag: 'e1', sha256: 's1' }],
      ['deleted_remote.xml', { etag: 'e1', sha256: 's1' }],
      ['deleted_remote_local_edit.xml', { etag: 'e1', sha256: 's1' }],
      ['gone_both.xml', { etag: 'e1', sha256: 's1' }],
      ['global.xml', { etag: 'g1', sha256: 'gs1' }],
    ]);
    const local = new Map([
      ['unchanged.xml', 's1'],
      ['local_edit.xml', 's2'],
      ['remote_edit.xml', 's1'],
      ['both_edit.xml', 's2'],
      ['deleted_remote.xml', 's1'],
      ['deleted_remote_local_edit.xml', 's2'],
      ['new_local.xml', 'nl1'],
      ['both_new.xml', 'bn1'],
      ['global.xml', 'tampered'],
    ]);
    const remote = new Map([
      ['unchanged.xml', 'e1'],
      ['local_edit.xml', 'e1'],
      ['remote_edit.xml', 'e2'],
      ['both_edit.xml', 'e2'],
      ['missing_local.xml', 'e1'],
      ['new_remote.xml', 'nr1'],
      ['both_new.xml', 'bn_etag'],
      ['global.xml', 'g1'],
    ]);
    const steps = reconcile(bases, local, remote, new Set(['global.xml']));

    expect(steps.has('unchanged.xml')).toBe(false);
    expect(steps.get('local_edit.xml')).toBe(SyncStep.UPLOAD);
    expect(steps.get('remote_edit.xml')).toBe(SyncStep.DOWNLOAD);
    expect(steps.get('both_edit.xml')).toBe(SyncStep.CONFLICT);
    expect(steps.get('missing_local.xml')).toBe(SyncStep.MISSING_LOCALLY);
    expect(steps.get('deleted_remote.xml')).toBe(SyncStep.DELETE_LOCAL);
    expect(steps.get('deleted_remote_local_edit.xml')).toBe(SyncStep.CONFLICT);
    expect(steps.get('gone_both.xml')).toBe(SyncStep.FORGET);
    expect(steps.get('new_local.xml')).toBe(SyncStep.UPLOAD);
    expect(steps.get('new_remote.xml')).toBe(SyncStep.DOWNLOAD);
    expect(steps.get('both_new.xml')).toBe(SyncStep.COMPARE);
    expect(steps.get('global.xml')).toBe(SyncStep.DOWNLOAD);
  });

  it('rejects symlinks, traversal paths, local-only paths, double sync claims, and preserves identity on rename', () => {
    const base = path.join(tempRoot, 'projects');
    const loc1 = ProjectFolder.locationFor(base, platform.origin, { id: 'proj-12345678-abcd', name: 'Demo' });
    const folder = new ProjectFolder(loc1);
    const claim = folder.claimForSync();
    expect(() => folder.claimForSync()).toThrow(FolderInUseError);
    folder.initializeIdentity({ origin: platform.origin, projectId: 'proj-12345678-abcd', projectName: 'Demo' });
    claim.close();

    // After renaming on the platform, locationFor reuses the exact same folder via persisted identity
    const locRenamed = ProjectFolder.locationFor(base, platform.origin, {
      id: 'proj-12345678-abcd',
      name: 'Renamed Demo',
    });
    expect(locRenamed).toBe(loc1);

    // Path safety & local-only exclusions
    expect(folder.resolve('../escape.xml')).toBeNull();
    expect(folder.resolve('.datamimic/workspace.json')).toBeNull();
    expect(folder.resolve('.git/HEAD')).toBeNull();
    expect(folder.resolve('.vscode/settings.json')).toBeNull();
    expect(folder.resolve('notes.tmp')).toBeNull();
    expect(folder.resolve('backup~')).toBeNull();
    expect(folder.resolve('datamimic.xml')).toBe(path.join(folder.root, 'datamimic.xml'));

    // Symlink inside folder must be rejected
    const outside = path.join(tempRoot, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(folder.root, 'link.xml'));
    expect(folder.resolve('link.xml')).toBeNull();
  });

  it('keeps latest tree result even when an older request arrives last', () => {
    const latest = new LatestResult<string>();
    const t1 = latest.begin();
    const t2 = latest.begin();
    expect(latest.offer(t2, 'newer')).toBe('newer');
    expect(latest.offer(t1, 'older')).toBe('newer');
    expect(latest.current).toBe('newer');
  });

  it('downloads, uploads edits, guards unsaved buffers, resolves conflicts, handles missing files, deletes, and moves', async () => {
    const project = platform.addProject('proj-1', 'Shop');
    platform.putFile('proj-1', 'datamimic.xml', '<setup/>');
    platform.putFile('proj-1', 'global/shared.csv', 'a,b\n1,2\n', { source: 'global', readonly: true });

    const { sessions, http } = await signedInSession();
    const folder = new ProjectFolder(path.join(tempRoot, 'shop'));
    const unsaved = new Set<string>();
    const missingEvents: Set<string>[] = [];
    const problemEvents: string[] = [];

    const session = new WorkspaceSession(
      'proj-1',
      folder,
      new WorkspaceApi(http),
      new LocksApi(http),
      sessions,
      http.clientBindingId,
      {
        hasUnsavedEdits: (file) => unsaved.has(path.resolve(file)),
        filesChanged: () => {},
      },
    );
    session.onUpdate((u) => {
      if (u.kind === 'missingLocally') {
        missingEvents.push(u.paths);
      }
      if (u.kind === 'syncProblem') {
        problemEvents.push(u.message);
      }
    });

    try {
      await session.sync.syncNow();
      const xmlLocal = path.join(folder.root, 'datamimic.xml');
      const sharedLocal = path.join(folder.root, 'global', 'shared.csv');
      expect(fs.readFileSync(xmlLocal, 'utf8')).toBe('<setup/>');
      expect(fs.readFileSync(sharedLocal, 'utf8')).toBe('a,b\n1,2\n');

      // Local edit uploads with lease + ETag
      fs.writeFileSync(xmlLocal, '<setup count="10"/>');
      session.sync.localChanged('datamimic.xml');
      await session.sync.awaitUploads();
      expect(project.files.get('datamimic.xml')?.content.toString('utf8')).toBe('<setup count="10"/>');

      // Platform update does NOT overwrite an unsaved editor buffer
      unsaved.add(path.resolve(xmlLocal));
      platform.putFile('proj-1', 'datamimic.xml', '<setup count="99"/>');
      await session.refreshTree();
      await session.sync.syncNow();
      expect(fs.readFileSync(xmlLocal, 'utf8')).toBe('<setup count="10"/>');
      expect(session.hasPlatformUpdate('datamimic.xml')).toBe(true);

      // Clear unsaved flag -> conflict when local also changed
      unsaved.delete(path.resolve(xmlLocal));
      fs.writeFileSync(xmlLocal, '<setup count="local-conflict"/>');
      await session.sync.syncNow();
      expect(session.sync.isConflict('datamimic.xml')).toBe(true);

      // Resolve conflict with Keep Mine -> uploads local version
      await session.sync.keepLocalVersion('datamimic.xml');
      await session.sync.awaitUploads();
      expect(session.sync.isConflict('datamimic.xml')).toBe(false);
      expect(project.files.get('datamimic.xml')?.content.toString('utf8')).toBe('<setup count="local-conflict"/>');

      // External delete reports missingLocally and never deletes on platform automatically
      fs.unlinkSync(xmlLocal);
      await session.sync.syncNow();
      expect(project.files.has('datamimic.xml')).toBe(true);
      expect(missingEvents.some((s) => s.has('datamimic.xml'))).toBe(true);

      // Restore missing file
      await session.sync.restoreMissing(['datamimic.xml']);
      expect(fs.readFileSync(xmlLocal, 'utf8')).toBe('<setup count="local-conflict"/>');

      // IDE move -> renames on platform; refused move undoes locally
      const movedLocal = path.join(folder.root, 'model.xml');
      fs.renameSync(xmlLocal, movedLocal);
      session.sync.moved('datamimic.xml', 'model.xml');
      await waitFor(() => project.files.has('model.xml'));
      expect(project.files.has('datamimic.xml')).toBe(false);

      platform.refuseMovePaths.add('model.xml');
      fs.renameSync(movedLocal, xmlLocal);
      session.sync.moved('model.xml', 'datamimic.xml');
      await waitFor(() => fs.existsSync(movedLocal));
      expect(problemEvents.some((m) => m.includes('Could not move model.xml'))).toBe(true);

      // Case-twin files are skipped and reported
      platform.putFile('proj-1', 'Case.xml', '<a/>');
      platform.putFile('proj-1', 'case.xml', '<b/>');
      await session.refreshTree();
      await session.sync.syncNow();
      expect(problemEvents.some((m) => m.includes('Case.xml') && m.includes('case.xml'))).toBe(true);

      // Read-only global file tampering is restored from platform
      fs.chmodSync(sharedLocal, 0o644);
      fs.writeFileSync(sharedLocal, 'tampered');
      await session.sync.syncNow();
      expect(fs.readFileSync(sharedLocal, 'utf8')).toBe('a,b\n1,2\n');
      expect(sha256(fs.readFileSync(sharedLocal))).toBe(sha256(Buffer.from('a,b\n1,2\n')));

      // IDE delete removes the file on the platform; a refused delete restores it locally
      platform.putFile('proj-1', 'temp.xml', '<temp/>');
      platform.putFile('proj-1', 'protected.xml', '<keep/>');
      await session.refreshTree();
      await session.sync.syncNow();

      fs.unlinkSync(path.join(folder.root, 'temp.xml'));
      session.sync.deleted('temp.xml');
      await waitFor(() => !project.files.has('temp.xml'));

      platform.refuseDeletePaths.add('protected.xml');
      fs.unlinkSync(path.join(folder.root, 'protected.xml'));
      session.sync.deleted('protected.xml');
      await waitFor(() => fs.existsSync(path.join(folder.root, 'protected.xml')));
      expect(project.files.has('protected.xml')).toBe(true);
    } finally {
      await session.beginShutdown(true);
    }
  });

  it('connects live workspace event stream, receives lock projections, handles takeover, 403 refusal, and 4001 superseded', async () => {
    const project = platform.addProject('proj-ws', 'Collab');
    platform.putFile('proj-ws', 'datamimic.xml', '<setup/>');
    project.locks.set('datamimic.xml', {
      clientBindingId: 'other-client',
      ownerName: 'alice@example.com',
      generation: 'gen-other',
      renewAfterSeconds: 20,
      leaseTtlSeconds: 60,
    });

    const { sessions, http } = await signedInSession();
    const folder = new ProjectFolder(path.join(tempRoot, 'collab'));
    const session = new WorkspaceSession(
      'proj-ws',
      folder,
      new WorkspaceApi(http),
      new LocksApi(http),
      sessions,
      http.clientBindingId,
      { hasUnsavedEdits: () => false, filesChanged: () => {} },
    );

    try {
      session.start();
      await waitFor(() => session.streamState === StreamState.LIVE);

      const access = session.locks.access('datamimic.xml');
      expect(access.kind).toBe('lockedBy');
      if (access.kind === 'lockedBy') {
        expect(access.ownerName).toBe('alice@example.com');
        expect(access.generation).toBe('gen-other');
        const grant = await session.takeOver('datamimic.xml', access.generation);
        expect(grant.generation).not.toBe('gen-other');
        expect(session.locks.access('datamimic.xml').kind).toBe('allowed');
      }
    } finally {
      await session.beginShutdown(true);
    }

    // 403 refused state stops retries
    platform.nextEventsHandshakeStatus = 403;
    const states: StreamState[] = [];
    const refusedStream = new WorkspaceEventStream(
      sessions,
      'client-a',
      'proj-ws',
      () => {},
      (s) => states.push(s),
      () => {},
      [50],
    );
    refusedStream.start();
    await waitFor(() => states.includes(StreamState.REFUSED));
    refusedStream.close();

    // 4001 close marks stream SUPERSEDED
    const states2: StreamState[] = [];
    const supStream = new WorkspaceEventStream(
      sessions,
      'client-a',
      'proj-ws',
      () => {},
      (s) => states2.push(s),
      () => {},
      [50],
    );
    supStream.start();
    await waitFor(() => states2.includes(StreamState.LIVE));
    for (const ws of platform.eventSockets.get('proj-ws') ?? []) {
      ws.close(4001, 'Superseded');
    }
    await waitFor(() => states2.includes(StreamState.SUPERSEDED));
    supStream.close();
  });
});
