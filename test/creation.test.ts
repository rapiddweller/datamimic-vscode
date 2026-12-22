// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectDelimiter } from '../src/core/creation/container/csvDelimiter.js';
import { migrationFlows } from '../src/core/creation/container/migrationFlows.js';
import { modelFlows, uploadNameProblem } from '../src/core/creation/container/modelFlows.js';
import { templateFlows } from '../src/core/creation/container/templateFlows.js';
import { createOnPlatform, embeddedProblem, existingTargets, pullCreated, sourceProblem, withEmbeddedFiles } from '../src/core/creation/street/createFile.js';
import { PlatformErrorCode, PlatformException } from '../src/core/platform/index.js';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
import { SessionService } from '../src/core/platform/sessionService.js';
import { LocksApi } from '../src/core/workspace/locksApi.js';
import { ProjectFolder } from '../src/core/workspace/projectFolder.js';
import { WorkspaceApi } from '../src/core/workspace/workspaceApi.js';
import { WorkspaceSession } from '../src/core/workspace/workspaceSession.js';
import { FakePlatform } from './fakePlatform.js';
import { testTransport } from './testTransport.js';
import { SessionExpiredException } from '../src/core/platform/index.js';
import { createWorkspaceCreationPort } from '../src/core/workspace/index.js';

describe('File creation, model generation, and GWA/AMA migration', () => {
  let platform: FakePlatform;
  let tempRoot: string;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-create-'));
  });

  afterEach(async () => {
    await platform.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('limits a creation port to the sign-in that it was bound to', async () => {
    platform.addProject('p-bound', 'Bound');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const port = createWorkspaceCreationPort(testTransport(sessions, 'bound-client'));
    const bound = port.forContext(sessions.currentContext()!);
    await expect(bound.listTemplates('p-bound')).resolves.toBeDefined();

    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);

    await expect(bound.listTemplates('p-bound')).rejects.toBeInstanceOf(SessionExpiredException);
    await expect(bound.createFromTemplate('p-bound', 'data', 'users', '.xml')).rejects.toBeInstanceOf(
      SessionExpiredException,
    );
  });

  it('detects CSV delimiters accurately with quote awareness and platform tie-break order', () => {
    expect(detectDelimiter('id;name;city\n1;"a,b";Berlin\n2;Bob;Munich\n')).toBe(';');
    expect(detectDelimiter('a|b|c\n1|2|3\n')).toBe('|');
    expect(detectDelimiter('a,b\n1,2\ntruncated-last-line')).toBe(',');
    expect(detectDelimiter('single_column\nval1\n')).toBeNull();
  });

  it('validates upload names and avoids replacing the source XML file', () => {
    expect(uploadNameProblem('customers_1')).toBeNull();
    expect(uploadNameProblem('')).toBeTruthy();
    expect(uploadNameProblem('-bad')).toBeTruthy();
    expect(uploadNameProblem('a..b')).toBeTruthy();
    expect(uploadNameProblem('a--b')).toBeTruthy();

    const flows = modelFlows('/tmp/customers.xml', 'models', 'models/customers.xml');
    expect(flows).toHaveLength(2);
    expect(flows[0].initialName).toBe('customers-model');
    expect(flows[0].nameProblem('customers')).toContain('replaces the source file');
  });

  it('creates files from platform templates, reports HTTP 412, and pulls them locally', async () => {
    platform.addProject('p-create', 'CreateDemo');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'create-client');
    const workspaceApi = new WorkspaceApi(http);
    const port = createWorkspaceCreationPort({ http });
    const folder = new ProjectFolder(path.join(tempRoot, 'proj'));
    const session = new WorkspaceSession({
      projectId: 'p-create',
      folder,
      workspace: workspaceApi,
      locksApi: new LocksApi(http),
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    try {
      const templates = await workspaceApi.templates('p-create');
      const flows = templateFlows(templates);
      expect(flows.map((f) => f.label)).toEqual(['Model (.xml)', 'Ent Csv (.ent.csv)']);

      const req = flows[1].toRequest('data', 'users');
      const res = await createOnPlatform(req, port, session);
      expect(res).toEqual({ kind: 'created', paths: ['data/users.ent.csv'] });

      const pulled = await pullCreated(['data/users.ent.csv'], session);
      expect(pulled[0].local).toBe(path.join(folder.root, 'data', 'users.ent.csv'));
      expect(fs.existsSync(pulled[0].local!)).toBe(true);

      // Creating again returns HTTP 412 FILE_DESTINATION_EXISTS
      await expect(createOnPlatform(req, port, session)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PlatformException &&
          err.status === 412 &&
          err.code === PlatformErrorCode.FILE_DESTINATION_EXISTS,
      );
    } finally {
      await session.beginShutdown(true);
    }
  });

  it('runs JSON/CSV model uploads and GWA/AMA migrations with overwrite checks, outage tolerance, and base64 INI embedding', async () => {
    platform.addProject('p-up', 'UploadDemo');
    platform.putFile('p-up', 'template/old.xml', '<old/>');

    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'up-client');
    const workspaceApi = new WorkspaceApi(http);
    const port = createWorkspaceCreationPort({ http });
    const folder = new ProjectFolder(path.join(tempRoot, 'up-proj'));
    const session = new WorkspaceSession({
      projectId: 'p-up',
      folder,
      workspace: workspaceApi,
      locksApi: new LocksApi(http),
      transport: testTransport(sessions, http.clientBindingId),
      editor: { hasUnsavedEdits: () => false, filesChanged: () => {} },
    });

    try {
      // JSON model with template upload + transient poll outage recovery
      const jsonSource = path.join(tempRoot, 'orders.json');
      fs.writeFileSync(jsonSource, '[{"id":1}]');
      expect(sourceProblem(jsonSource)).toBeNull();

      const jsonFlows = modelFlows(jsonSource);
      const tplReq = jsonFlows[1].toRequest('models', 'orders');
      platform.failNextUploadPollCount = 2; // 2 transient 503s tolerated (< 5)
      const jsonRes = await createOnPlatform(tplReq, port, session, {
        pollIntervalMs: 10,
        deadlineMs: 5_000,
      });
      expect(jsonRes).toEqual({
        kind: 'created',
        paths: ['models/orders.xml', 'models/orders.template.json'],
      });

      // AMA migration embeds .ini as base64 and checks template folder for existing files
      const amaSource = path.join(tempRoot, 'legacy.ama');
      const iniFile = path.join(tempRoot, 'legacy.ini');
      fs.writeFileSync(amaSource, 'ama-bytes');
      fs.writeFileSync(iniFile, '[ama]\nmode=test\n');
      expect(embeddedProblem(iniFile)).toBeNull();

      const amaFlow = migrationFlows(amaSource)[0];
      const embeddedValues = withEmbeddedFiles(amaFlow.fields, {
        iniContentB64: iniFile,
        templateDirectory: 'template',
      });
      const amaReq = amaFlow.toRequest('', 'legacy', embeddedValues);
      expect(amaReq.kind).toBe('fromUpload');
      if (amaReq.kind === 'fromUpload') {
        const cfg = amaReq.customFields['amaConfig'] as { iniContentB64: string };
        expect(Buffer.from(cfg.iniContentB64, 'base64').toString('utf8')).toBe('[ama]\nmode=test\n');
      }

      const existing = await existingTargets(amaReq, port, session);
      expect(existing).toContain('template/old.xml');

      const amaRes = await createOnPlatform(amaReq, port, session, {
        pollIntervalMs: 10,
        deadlineMs: 5_000,
      });
      expect(amaRes).toEqual({ kind: 'created', paths: ['legacy.xml', 'template/edi_1.xml'] });

      // 409 UPLOAD_GENERATE_ALREADY_RUNNING
      platform.uploadAlreadyRunning = true;
      await expect(createOnPlatform(amaReq, port, session)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PlatformException &&
          err.status === 409 &&
          err.code === PlatformErrorCode.UPLOAD_GENERATE_ALREADY_RUNNING,
      );
    } finally {
      await session.beginShutdown(true);
    }
  });
});
