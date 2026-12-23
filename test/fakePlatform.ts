// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { sleep } from '../src/core/platform/asyncUtils.js';
import { PlatformOrigin } from '../src/core/platform/identity.js';
import { SESSION_COOKIE } from '../src/core/platform/platformHttp.js';
import type { LockProjection, WorkspaceEvent } from '../src/core/workspace/workspaceEvents.js';

export async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(25);
  }
  throw new Error('Timed out waiting for condition.');
}

export interface FakeFile {
  content: Buffer;
  etag: string;
  source?: 'current' | 'global';
  readonly?: boolean;
  hidden?: boolean;
}

export interface FakeLock {
  clientBindingId: string;
  ownerName: string;
  generation: string;
  renewAfterSeconds: number;
  leaseTtlSeconds: number;
}

export interface FakeProject {
  id: string;
  name: string;
  revision: number;
  files: Map<string, FakeFile>;
  directories: Set<string>;
  locks: Map<string, FakeLock>;
  lspEnabled: boolean;
  tokens: Map<string, { role: string; expirationDate: string; secret: string }>;
  assignableRoles: string[];
}

export interface FakeTask {
  taskId: string;
  status: string;
  name?: string;
  queuedAt?: string;
  log: string;
  logCompleted: boolean;
  previews: unknown[];
  artifacts: Map<string, { content: Buffer; size: string }>;
  comment: string | null;
  commentUpdatedBy: string | null;
  commentUpdatedAt: string | null;
}

export interface FakeUploadTask {
  taskId: string;
  pollsRemaining: number;
  outcome: { kind: 'succeeded'; paths: string[] } | { kind: 'failed'; message: string };
}

/**
 * In-process HTTP + WebSocket test double implementing the DATAMIMIC Platform 4.2.0 API.
 */
export class FakePlatform {
  private server: http.Server;
  private wss: WebSocketServer;
  public origin!: PlatformOrigin;

  public validEmail = 'dev@rapiddweller.com';
  public validPassword = 'secret';
  public activeSessions = new Set<string>();
  public revokedSessions = new Set<string>();
  public projectActions = new Map<string, Record<string, boolean>>();
  public activeOAuthTokens = new Set<string>();
  public activeRefreshTokens = new Map<string, string>();
  public revokedOAuthTokens = new Set<string>();
  public registeredOAuthClients = new Map<string, string[]>();
  public pendingOAuthCodes = new Map<string, { clientId: string; redirectUri: string; codeChallenge: string }>();
  public projects = new Map<string, FakeProject>();
  public templates: Array<{ label: string; extension: string }> = [
    { label: 'Model (.xml)', extension: '.xml' },
    { label: 'Ent Csv (.ent.csv)', extension: '.ent.csv' },
  ];
  public tasks = new Map<string, FakeTask>();
  public uploadTasks = new Map<string, FakeUploadTask>();
  public eventSockets = new Map<string, Set<WebSocket>>();
  public lspSockets = new Set<WebSocket>();
  public lastLspHandshakeHeaders: http.IncomingHttpHeaders | null = null;
  public nextEventsHandshakeStatus: number | null = null;
  public nextLspHandshakeStatus: number | null = null;
  public lspBinaryFrames = true;
  public failNextUploadPollCount = 0;
  public uploadAlreadyRunning = false;
  public tokenNameConflictOnce = false;
  public refuseDeletePaths = new Set<string>();
  public refuseMovePaths = new Set<string>();
  public lastOperateBody: string | null = null;
  public overrideMePayload: unknown | undefined = undefined;
  public overrideProjectsPayload: unknown | undefined = undefined;
  public overrideTreePayload: unknown | undefined = undefined;

  private etagCounter = 1;
  private lockCounter = 1;
  private tokenCounter = 1;
  private taskCounter = 1;
  private uploadCounter = 1;

  constructor() {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.origin = PlatformOrigin.parse(`http://127.0.0.1:${addr.port}`);
  }

  async stop(): Promise<void> {
    for (const set of this.eventSockets.values()) {
      for (const ws of set) {
        ws.terminate();
      }
    }
    for (const ws of this.lspSockets) {
      ws.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  addProject(id: string, name: string): FakeProject {
    const project: FakeProject = {
      id,
      name,
      revision: 1,
      files: new Map(),
      directories: new Set(),
      locks: new Map(),
      lspEnabled: true,
      tokens: new Map(),
      assignableRoles: ['viewer', 'runner', 'editor'],
    };
    this.projects.set(id, project);
    return project;
  }

  putFile(
    projectId: string,
    filePath: string,
    content: string | Buffer,
    opts: { source?: 'current' | 'global'; readonly?: boolean; hidden?: boolean } = {},
  ): string {
    const project = this.projects.get(projectId)!;
    const etag = `etag-${this.etagCounter++}`;
    project.files.set(filePath, {
      content: typeof content === 'string' ? Buffer.from(content, 'utf8') : content,
      etag,
      source: opts.source ?? 'current',
      readonly: opts.readonly ?? false,
      hidden: opts.hidden ?? false,
    });
    project.revision += 1;
    return etag;
  }

  broadcastEvent(projectId: string, event: WorkspaceEvent): void {
    this.broadcastRawEvent(projectId, JSON.stringify(event));
  }

  broadcastRawEvent(projectId: string, text: string): void {
    const sockets = this.eventSockets.get(projectId);
    if (!sockets) {
      return;
    }
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(text);
      }
    }
  }

  issueOAuthCode(clientId: string, redirectUri: string, codeChallenge: string): string {
    const code = `code-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.pendingOAuthCodes.set(code, { clientId, redirectUri, codeChallenge });
    return code;
  }

  private isAuthenticated(req: http.IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      return this.activeOAuthTokens.has(token);
    }
    const cookie = req.headers.cookie ?? '';
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;\\s]+)`));
    return Boolean(match && this.activeSessions.has(match[1]));
  }

  private sessionFrom(req: http.IncomingMessage): string | null {
    const cookie = req.headers.cookie ?? '';
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;\\s]+)`));
    return match ? match[1] : null;
  }

  private hasValidOrigin(req: http.IncomingMessage): boolean {
    return req.headers.origin === this.origin.value;
  }

  private handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', this.origin.value);
    const pathname = url.pathname;

    if (pathname.startsWith('/lsp/')) {
      this.lastLspHandshakeHeaders = { ...req.headers };
      if (this.nextLspHandshakeStatus !== null) {
        const code = this.nextLspHandshakeStatus;
        this.nextLspHandshakeStatus = null;
        socket.write(`HTTP/1.1 ${code} Rejected\r\n\r\n`);
        socket.destroy();
        return;
      }
      if (!this.isAuthenticated(req) || !this.hasValidOrigin(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const projectId = decodeURIComponent(pathname.slice('/lsp/'.length));
      const project = this.projects.get(projectId);
      if (!project || !project.lspEnabled) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.lspSockets.add(ws);
        ws.on('close', () => this.lspSockets.delete(ws));
        ws.on('message', (data) => {
          const text = data.toString('utf8');
          const msg = JSON.parse(text) as { id?: number; method?: string; params?: unknown };
          if (msg.method === 'initialize') {
            const reply = JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { capabilities: { textDocumentSync: 1 }, echoedParams: msg.params },
            });
            ws.send(this.lspBinaryFrames ? Buffer.from(reply, 'utf8') : reply);
          } else if (msg.method === 'datamimic/echo') {
            const reply = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: msg.params });
            ws.send(this.lspBinaryFrames ? Buffer.from(reply, 'utf8') : reply);
          } else if (msg.method === 'datamimic/policyClose') {
            ws.close(1008, 'LSP disabled');
          }
        });
      });
      return;
    }

    const eventsMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)\/workspace\/events$/);
    if (eventsMatch) {
      if (this.nextEventsHandshakeStatus !== null) {
        const code = this.nextEventsHandshakeStatus;
        this.nextEventsHandshakeStatus = null;
        socket.write(`HTTP/1.1 ${code} Error\r\n\r\n`);
        socket.destroy();
        return;
      }
      if (!this.isAuthenticated(req) || !this.hasValidOrigin(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const projectId = decodeURIComponent(eventsMatch[1]);
      const clientBinding = String(req.headers['x-datamimic-client-binding'] ?? '');
      const project = this.projects.get(projectId);
      if (!project) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        let set = this.eventSockets.get(projectId);
        if (!set) {
          set = new Set();
          this.eventSockets.set(projectId, set);
        }
        set.add(ws);
        ws.on('close', () => set?.delete(ws));
        const locks: Record<string, LockProjection> = {};
        for (const [p, lock] of project.locks.entries()) {
          locks[p] = {
            state: 'held',
            owner_name: lock.ownerName,
            owner_relation: lock.clientBindingId === clientBinding ? 'this_client' : 'other_user',
            lock_generation: lock.generation,
            renew_after_seconds: lock.renewAfterSeconds,
          };
        }
        const snapshot: WorkspaceEvent = {
          type: 'snapshot',
          tree_revision: String(project.revision),
          transport: { keepalive_interval_seconds: 5, stale_after_seconds: 15 },
          locks,
        };
        ws.send(JSON.stringify(snapshot));
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawBody = await readAll(req);
    const url = new URL(req.url ?? '/', this.origin.value);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // Login
    if (method === 'POST' && pathname === '/api/v2/session/login') {
      if (!this.hasValidOrigin(req)) {
        return sendJson(res, 403, { code: 'AUTH_ORIGIN_FORBIDDEN', detail: 'Origin mismatch.' });
      }
      const params = new URLSearchParams(rawBody.toString('utf8'));
      if (params.get('username') === this.validEmail && params.get('password') === this.validPassword) {
        const sid = `sid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.activeSessions.add(sid);
        res.writeHead(204, { 'Set-Cookie': `${SESSION_COOKIE}=${sid}; HttpOnly; Path=/` });
        res.end();
        return;
      }
      return sendJson(res, 401, { detail: 'Invalid email or password.' });
    }

    // Logout
    if (method === 'POST' && pathname === '/api/v2/session/logout') {
      const sid = this.sessionFrom(req);
      if (sid) {
        this.activeSessions.delete(sid);
        this.revokedSessions.add(sid);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // OAuth Dynamic Client Registration
    if (method === 'POST' && pathname === '/api/v2/oauth/register') {
      const payload = JSON.parse(rawBody.toString('utf8')) as { redirect_uris?: string[] };
      const clientId = `client-${this.registeredOAuthClients.size + 1}`;
      this.registeredOAuthClients.set(clientId, payload.redirect_uris ?? []);
      return sendJson(res, 201, { client_id: clientId, redirect_uris: payload.redirect_uris ?? [] });
    }

    // OAuth Token Exchange & Refresh
    if (method === 'POST' && pathname === '/api/v2/oauth/token') {
      const params = new URLSearchParams(rawBody.toString('utf8'));
      const grantType = params.get('grant_type');
      const clientId = params.get('client_id') ?? '';
      if (grantType === 'authorization_code') {
        const code = params.get('code') ?? '';
        const pending = this.pendingOAuthCodes.get(code);
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
        if (
          !pending ||
          pending.clientId !== clientId ||
          pending.redirectUri !== params.get('redirect_uri') ||
          pending.codeChallenge !== challenge
        ) {
          return sendJson(res, 400, { error: 'invalid_grant' });
        }
        this.pendingOAuthCodes.delete(code);
        const accessToken = `oat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const refreshToken = `ort-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.activeOAuthTokens.add(accessToken);
        this.activeRefreshTokens.set(refreshToken, clientId);
        return sendJson(res, 200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'datamimic',
        });
      }
      if (grantType === 'refresh_token') {
        const refreshToken = params.get('refresh_token') ?? '';
        if (this.activeRefreshTokens.get(refreshToken) !== clientId) {
          return sendJson(res, 400, { error: 'invalid_grant' });
        }
        this.activeRefreshTokens.delete(refreshToken);
        const accessToken = `oat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const nextRefresh = `ort-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.activeOAuthTokens.add(accessToken);
        this.activeRefreshTokens.set(nextRefresh, clientId);
        return sendJson(res, 200, {
          access_token: accessToken,
          refresh_token: nextRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'datamimic',
        });
      }
      return sendJson(res, 400, { error: 'unsupported_grant_type' });
    }

    // OAuth Revocation
    if (method === 'POST' && pathname === '/api/v2/oauth/revoke') {
      const params = new URLSearchParams(rawBody.toString('utf8'));
      const token = params.get('token') ?? '';
      this.activeOAuthTokens.delete(token);
      this.activeRefreshTokens.delete(token);
      this.revokedOAuthTokens.add(token);
      res.writeHead(200);
      res.end();
      return;
    }

    // Streamable HTTP MCP endpoint authenticated by short-lived project access token (no browser session cookie)
    const mcpMatch = pathname.match(/^\/api\/v2\/mcp\/projects\/([^/]+)$/);
    if (method === 'POST' && mcpMatch) {
      const mcpProjectId = decodeURIComponent(mcpMatch[1]);
      const mcpProject = this.projects.get(mcpProjectId);
      if (!mcpProject) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Project not found.' });
      }
      const authHeader = req.headers.authorization;
      const bearer =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : '';
      const validToken = Array.from(mcpProject.tokens.values()).find((t) => t.secret === bearer);
      if (!validToken) {
        return sendJson(res, 401, { detail: 'Invalid or revoked project access token.' });
      }
      const binding = String(req.headers['x-datamimic-client-binding'] ?? '');
      if (!binding.startsWith('dm-agent-')) {
        return sendJson(res, 400, { detail: 'Missing agent client binding header.' });
      }
      const rpc = JSON.parse(rawBody.toString('utf8')) as { jsonrpc?: string; id?: number | string; method?: string };
      if (rpc.method === 'initialize') {
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: `datamimic-${mcpProject.id}`, version: '1.0.0' },
            capabilities: { tools: {} },
          },
        });
      }
      if (rpc.method === 'tools/list') {
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id ?? 2,
          result: {
            tools: [{ name: 'datamimic_list_files', description: 'List files in the DATAMIMIC project.' }],
          },
        });
      }
      return sendJson(res, 400, { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: 'Method not found' } });
    }

    // All other routes require authenticated cookie + exact Origin on unsafe methods
    if (!this.isAuthenticated(req)) {
      return sendJson(res, 401, { detail: 'Session expired.' });
    }
    if (method !== 'GET' && !this.hasValidOrigin(req)) {
      return sendJson(res, 403, { code: 'AUTH_ORIGIN_FORBIDDEN', detail: 'Bad Origin.' });
    }

    // Account
    if (method === 'GET' && pathname === '/api/v2/me') {
      if (this.overrideMePayload !== undefined) {
        return sendJson(res, 200, this.overrideMePayload);
      }
      return sendJson(res, 200, { id: 42, email: this.validEmail, first_name: 'Dev', last_name: 'User' });
    }

    // Projects search
    if (method === 'POST' && pathname === '/api/v2/projects/search') {
      if (this.overrideProjectsPayload !== undefined) {
        return sendJson(res, 200, this.overrideProjectsPayload);
      }
      const parsed = JSON.parse(rawBody.toString('utf8')) as { pagination?: { page?: number; per_page?: number } };
      const page = parsed.pagination?.page ?? 1;
      const all = Array.from(this.projects.values()).map((p) => ({ identifier: p.id, name: p.name }));
      return sendJson(res, 200, {
        data: all,
        meta: { pagination: { next_page_num: null, current_page: page, total_pages: 1 } },
      });
    }

    // Cancel task
    const cancelMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      const task = this.tasks.get(decodeURIComponent(cancelMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      task.status = 'CANCELLED';
      task.logCompleted = true;
      return sendJson(res, 200, { status: 'CANCELLED' });
    }

    // Project-scoped routes
    const projMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)(\/.*)?$/);
    if (!projMatch) {
      return sendJson(res, 404, { code: 'NOT_FOUND', detail: `Unknown route ${method} ${pathname}` });
    }
    const projectId = decodeURIComponent(projMatch[1]);
    const sub = projMatch[2] ?? '';
    const project = this.projects.get(projectId);
    if (!project) {
      return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Project not found.' });
    }

    // Update project config (LSP toggle)
    if (method === 'PUT' && sub === '') {
      const body = JSON.parse(rawBody.toString('utf8')) as { config?: { lsp?: { enabled?: boolean } } };
      if (typeof body.config?.lsp?.enabled === 'boolean') {
        project.lspEnabled = body.config.lsp.enabled;
      }
      return sendJson(res, 200, { identifier: project.id, config: { lsp: { enabled: project.lspEnabled } } });
    }

    // LSP init
    if (method === 'GET' && sub === '/lsp/init') {
      if (!project.lspEnabled) {
        return sendJson(res, 403, { code: 'LSP_DISABLED', detail: 'Language server is disabled.' });
      }
      return sendJson(res, 200, {
        project_id: project.id,
        root_uri: `datamimic://project/${encodeURIComponent(project.id)}`,
        version: '4.2.0',
      });
    }

    // Access roles
    if (method === 'GET' && sub === '/access') {
      const actions = this.projectActions.get(project.id) ?? {
        'project.view': true,
        'task.run': true,
        'file.edit': true,
      };
      return sendJson(res, 200, {
        role: actions['file.edit'] ? 'editor' : 'viewer',
        actions,
        assignable_token_roles: project.assignableRoles,
      });
    }

    // Project access tokens
    if (sub === '/project-access-tokens' && method === 'GET') {
      const list = Array.from(project.tokens.entries()).map(([name, info]) => ({
        name,
        expiration_date: info.expirationDate,
      }));
      return sendJson(res, 200, list);
    }
    if (sub === '/project-access-tokens' && method === 'POST') {
      if (this.tokenNameConflictOnce) {
        this.tokenNameConflictOnce = false;
        return sendJson(res, 409, { code: 'TOKEN_NAME_CONFLICT', detail: 'Token name already exists.' });
      }
      const body = JSON.parse(rawBody.toString('utf8')) as { name: string; role: string; expiration_date: string };
      const secret = `pat-secret-${this.tokenCounter++}`;
      project.tokens.set(body.name, { role: body.role, expirationDate: body.expiration_date, secret });
      return sendJson(res, 201, { name: body.name, token: secret, expiration_date: body.expiration_date });
    }
    if (sub.startsWith('/project-access-tokens/') && method === 'DELETE') {
      const name = decodeURIComponent(sub.slice('/project-access-tokens/'.length));
      if (!project.tokens.delete(name)) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Token not found.' });
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // Workspace tree
    if (method === 'GET' && sub === '/workspace/tree') {
      if (this.overrideTreePayload !== undefined) {
        return sendJson(res, 200, this.overrideTreePayload);
      }
      const entries = [
        ...Array.from(project.directories).map((d) => ({ path: d, kind: 'directory', source: 'current' })),
        ...Array.from(project.files.entries()).map(([p, f]) => ({
          path: p,
          kind: 'file',
          source: f.source ?? 'current',
          readonly: f.readonly ?? false,
          hidden: f.hidden ?? false,
          etag: f.etag,
        })),
      ];
      return sendJson(res, 200, { project_id: project.id, revision: String(project.revision), entries });
    }

    // Workspace templates
    if (method === 'GET' && sub === '/workspace/templates') {
      return sendJson(res, 200, { templates: this.templates });
    }

    // Create from template (exact route before /workspace/files/)
    if (method === 'POST' && sub === '/workspace/files/from-template') {
      const body = JSON.parse(rawBody.toString('utf8')) as {
        file_extension: string;
        file_name: string;
        file_dir: string;
      };
      const filePath = body.file_dir ? `${body.file_dir}/${body.file_name}${body.file_extension}` : `${body.file_name}${body.file_extension}`;
      if (project.files.has(filePath)) {
        return sendJson(res, 412, { code: 'FILE_DESTINATION_EXISTS', detail: `File ${filePath} already exists.` });
      }
      this.putFile(project.id, filePath, `<template for="${filePath}"/>`);
      return sendJson(res, 201, { path: filePath });
    }

    // Workspace file GET / PUT
    if (sub.startsWith('/workspace/files/')) {
      const filePath = sub
        .slice('/workspace/files/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      if (method === 'GET') {
        const file = project.files.get(filePath);
        if (!file) {
          return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'File not found.' });
        }
        res.writeHead(200, { 'Content-Type': 'text/plain', ETag: file.etag });
        res.end(file.content.toString('base64'));
        return;
      }
      if (method === 'PUT') {
        const parsed = parseMultipart(req.headers['content-type'] ?? '', rawBody);
        const existing = project.files.get(filePath);
        const ifNoneMatch = req.headers['if-none-match'];
        const ifMatch = req.headers['if-match'];
        const lockGen = req.headers['x-datamimic-lock-generation'];
        if (ifNoneMatch === '*') {
          if (existing) {
            return sendJson(res, 409, { code: 'CONFLICT', detail: 'File already exists.' });
          }
          this.putFile(project.id, filePath, parsed.fileBytes);
          return sendJson(res, 201, { path: filePath });
        }
        if (!existing) {
          return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'File not found.' });
        }
        if (ifMatch !== existing.etag) {
          return sendJson(res, 412, { code: 'FILE_ETAG_MISMATCH', detail: 'File changed on platform.' });
        }
        const held = project.locks.get(filePath);
        if (!held || held.generation !== lockGen) {
          return sendJson(res, 423, { code: 'FILE_LOCK_REQUIRED', detail: 'Edit lock required.' });
        }
        this.putFile(project.id, filePath, parsed.fileBytes);
        return sendJson(res, 200, { path: filePath });
      }
    }

    // Directories
    if (method === 'PUT' && sub.startsWith('/workspace/directories/')) {
      const dirPath = sub
        .slice('/workspace/directories/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      project.directories.add(dirPath);
      project.revision += 1;
      return sendJson(res, 201, { path: dirPath });
    }

    // Delete entry
    if (method === 'DELETE' && sub.startsWith('/workspace/entries/')) {
      const entryPath = sub
        .slice('/workspace/entries/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      if (this.refuseDeletePaths.has(entryPath)) {
        return sendJson(res, 403, { detail: 'Delete refused by platform.' });
      }
      const kind = url.searchParams.get('kind');
      if (kind === 'file') {
        const file = project.files.get(entryPath);
        if (!file) {
          return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'File not found.' });
        }
        if (req.headers['if-match'] !== file.etag) {
          return sendJson(res, 412, { code: 'FILE_ETAG_MISMATCH', detail: 'ETag mismatch.' });
        }
        const held = project.locks.get(entryPath);
        if (!held || held.generation !== req.headers['x-datamimic-lock-generation']) {
          return sendJson(res, 423, { code: 'FILE_LOCK_REQUIRED', detail: 'Lock required.' });
        }
        project.files.delete(entryPath);
        project.locks.delete(entryPath);
        project.revision += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      project.directories.delete(entryPath);
      project.revision += 1;
      res.writeHead(204);
      res.end();
      return;
    }

    // Move entry
    if (method === 'POST' && sub === '/workspace/entries/move') {
      const body = JSON.parse(rawBody.toString('utf8')) as {
        source_path: string;
        destination_path: string;
        kind: 'file' | 'directory';
      };
      if (this.refuseMovePaths.has(body.source_path)) {
        return sendJson(res, 403, { detail: 'Move refused by platform.' });
      }
      if (body.kind === 'file') {
        const file = project.files.get(body.source_path);
        if (!file) {
          return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Source not found.' });
        }
        if (req.headers['if-match'] !== file.etag) {
          return sendJson(res, 412, { code: 'FILE_ETAG_MISMATCH', detail: 'ETag mismatch.' });
        }
        project.files.delete(body.source_path);
        project.files.set(body.destination_path, file);
        project.revision += 1;
        return sendJson(res, 200, { path: body.destination_path });
      }
      project.directories.delete(body.source_path);
      project.directories.add(body.destination_path);
      project.revision += 1;
      return sendJson(res, 200, { path: body.destination_path });
    }

    // Locks
    const lockMatch = sub.match(/^\/workspace\/locks\/(acquire|heartbeat|release|takeover)$/);
    if (method === 'POST' && lockMatch) {
      const op = lockMatch[1];
      const clientBinding = String(req.headers['x-datamimic-client-binding'] ?? '');
      const body = JSON.parse(rawBody.toString('utf8')) as { path: string; expected_generation?: string };
      const existing = project.locks.get(body.path);
      if (op === 'acquire') {
        if (existing && existing.clientBindingId !== clientBinding) {
          return sendJson(res, 423, { code: 'FILE_LOCK_OWNED_BY_OTHER', detail: 'Held by another client.' });
        }
        const grant: FakeLock = existing ?? {
          clientBindingId: clientBinding,
          ownerName: this.validEmail,
          generation: `gen-${this.lockCounter++}`,
          leaseTtlSeconds: 60,
          renewAfterSeconds: 20,
        };
        project.locks.set(body.path, grant);
        return sendJson(res, 200, {
          generation: grant.generation,
          lease_ttl_seconds: grant.leaseTtlSeconds,
          renew_after_seconds: grant.renewAfterSeconds,
        });
      }
      if (op === 'heartbeat') {
        if (!existing || existing.generation !== req.headers['x-datamimic-lock-generation']) {
          return sendJson(res, 423, { code: 'FILE_LOCK_SUPERSEDED', detail: 'Lock lost.' });
        }
        return sendJson(res, 200, {
          generation: existing.generation,
          lease_ttl_seconds: existing.leaseTtlSeconds,
          renew_after_seconds: existing.renewAfterSeconds,
        });
      }
      if (op === 'release') {
        if (existing && existing.generation === req.headers['x-datamimic-lock-generation']) {
          project.locks.delete(body.path);
        }
        return sendJson(res, 200, { released: true });
      }
      if (op === 'takeover') {
        if (!existing || existing.generation !== body.expected_generation) {
          return sendJson(res, 409, { code: 'FILE_LOCK_SUPERSEDED', detail: 'Lock generation changed.' });
        }
        const next: FakeLock = {
          clientBindingId: clientBinding,
          ownerName: this.validEmail,
          generation: `gen-${this.lockCounter++}`,
          leaseTtlSeconds: 60,
          renewAfterSeconds: 20,
        };
        project.locks.set(body.path, next);
        return sendJson(res, 200, {
          generation: next.generation,
          lease_ttl_seconds: next.leaseTtlSeconds,
          renew_after_seconds: next.renewAfterSeconds,
        });
      }
    }

    // Upload tasks
    if (method === 'POST' && sub === '/workspace/tasks/upload') {
      if (this.uploadAlreadyRunning) {
        return sendJson(res, 409, {
          code: 'UPLOAD_GENERATE_ALREADY_RUNNING',
          detail: 'Another upload generation task is already running.',
        });
      }
      const parsed = parseMultipart(req.headers['content-type'] ?? '', rawBody);
      const custom = JSON.parse(parsed.fields['custom_fields'] ?? '{}') as { file_name?: string; amaConfig?: { templateDirectory?: string } };
      const fileType = parsed.fields['file_type'] ?? '';
      const dir = parsed.fields['file_dir'] ?? '';
      const baseName = custom.file_name ?? 'generated';
      const taskId = `upload-${this.uploadCounter++}`;
      const paths: string[] = [];
      const join = (n: string) => (dir ? `${dir}/${n}` : n);
      if (fileType === 'gwa_migration') {
        paths.push(join(`${baseName}.opctl.csv`));
      } else if (fileType === 'ama_migration') {
        paths.push(join(`${baseName}.xml`));
        const tplDir = custom.amaConfig?.templateDirectory || 'template';
        paths.push(join(`${tplDir}/edi_1.xml`));
      } else {
        paths.push(join(`${baseName}.xml`));
        if (fileType === 'json_generate_template') {
          paths.push(join(`${baseName}.template.json`));
        } else if (fileType === 'xml_generate_template') {
          paths.push(join(`${baseName}.template.xml`));
        }
      }
      this.uploadTasks.set(taskId, {
        taskId,
        pollsRemaining: 1,
        outcome: { kind: 'succeeded', paths },
      });
      return sendJson(res, 202, { returncode: 3, task_id: taskId });
    }

    const uploadStatusMatch = sub.match(/^\/workspace\/tasks\/upload\/([^/]+)$/);
    if (method === 'GET' && uploadStatusMatch) {
      if (this.failNextUploadPollCount > 0) {
        this.failNextUploadPollCount -= 1;
        return sendJson(res, 503, { detail: 'Temporary outage.' });
      }
      const task = this.uploadTasks.get(decodeURIComponent(uploadStatusMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Upload task not found.' });
      }
      if (task.pollsRemaining > 0) {
        task.pollsRemaining -= 1;
        return sendJson(res, 200, { returncode: 3, task_id: task.taskId });
      }
      if (task.outcome.kind === 'failed') {
        return sendJson(res, 200, { returncode: 1, task_id: task.taskId, data: { error: task.outcome.message } });
      }
      for (const p of task.outcome.paths) {
        this.putFile(project.id, p, `<generated path="${p}"/>`);
      }
      return sendJson(res, 200, { returncode: 0, task_id: task.taskId, data: { file_uris: task.outcome.paths } });
    }

    // Generate dispatch
    if (method === 'POST' && sub === '/generate') {
      const taskId = `task-${this.taskCounter++}`;
      this.tasks.set(taskId, {
        taskId,
        status: 'RUNNING',
        name: 'Standard run',
        queuedAt: '2026-12-08T08:00:00Z',
        log: 'Starting generation...\n',
        logCompleted: false,
        previews: [],
        artifacts: new Map(),
        comment: null,
        commentUpdatedBy: null,
        commentUpdatedAt: null,
      });
      return sendJson(res, 202, { returncode: 3, task_id: taskId, message: 'Accepted' });
    }

    // Tasks search
    if (method === 'POST' && sub === '/tasks/search') {
      const body = JSON.parse(rawBody.toString('utf8')) as {
        filters?: { task_id?: string };
        pagination?: { page?: number; per_page?: number };
      };
      const all = Array.from(this.tasks.values()).reverse();
      const filtered = body.filters?.task_id
        ? all.filter((t) => t.taskId === body.filters?.task_id)
        : all;
      const page = body.pagination?.page ?? 1;
      const perPage = body.pagination?.per_page ?? 20;
      const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
      const slice = filtered.slice((page - 1) * perPage, page * perPage);
      return sendJson(res, 200, {
        data: slice.map((t) => ({
          task_id: t.taskId,
          status: t.status,
          name: t.name,
          date_queued: t.queuedAt,
          comment: t.comment,
          comment_updated_by: t.commentUpdatedBy,
          comment_updated_at: t.commentUpdatedAt,
        })),
        meta: { pagination: { current_page: page, total_pages: totalPages } },
      });
    }

    // Task comment
    const commentMatch = sub.match(/^\/tasks\/([^/]+)\/comment$/);
    if (method === 'PUT' && commentMatch) {
      const task = this.tasks.get(decodeURIComponent(commentMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      const body = JSON.parse(rawBody.toString('utf8')) as { comment?: string };
      const trimmed = (body.comment ?? '').trim();
      task.comment = trimmed || null;
      task.commentUpdatedBy = this.validEmail;
      task.commentUpdatedAt = '2026-12-08T09:00:00Z';
      return sendJson(res, 200, {
        comment: task.comment,
        comment_updated_by: task.commentUpdatedBy,
        comment_updated_at: task.commentUpdatedAt,
      });
    }

    // Task logs
    const logsMatch = sub.match(/^\/tasks\/([^/]+)\/logs$/);
    if (method === 'GET' && logsMatch) {
      const task = this.tasks.get(decodeURIComponent(logsMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Log-Completed': String(task.logCompleted),
      });
      res.end(task.log);
      return;
    }

    // Task preview
    const previewMatch = sub.match(/^\/task\/([^/]+)\/preview$/);
    if (method === 'GET' && previewMatch) {
      const task = this.tasks.get(decodeURIComponent(previewMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      return sendJson(res, 200, { preview: task.previews });
    }

    // Artifacts metadata
    const metaMatch = sub.match(/^\/tasks\/([^/]+)\/artifacts\/metadata$/);
    if (method === 'GET' && metaMatch) {
      const task = this.tasks.get(decodeURIComponent(metaMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      const artifacts = Array.from(task.artifacts.entries()).map(([p, info]) => ({
        path: p,
        size: info.size,
      }));
      return sendJson(res, 200, { artifacts });
    }

    // Artifact Operate API
    const operateMatch = sub.match(/^\/tasks\/([^/]+)\/artifacts\/operate$/);
    if (method === 'POST' && operateMatch) {
      this.lastOperateBody = rawBody.toString('utf8');
      const taskRef = decodeURIComponent(operateMatch[1]);
      const parsed = JSON.parse(this.lastOperateBody) as {
        rows: Array<{ id: string; artifact: string; operations: string[] }>;
      };
      return sendJson(res, 200, {
        task_id: taskRef === 'latest' ? 'task-latest' : taskRef,
        operate_id: 'op-123',
        artifacts: parsed.rows.map((row) => ({
          id: row.id,
          media_type: row.artifact.endsWith('.json') ? 'application/json' : 'application/xml',
          content: row.artifact.endsWith('.json') ? '{"ok":true}' : '<ok/>',
          outcomes: row.operations.map((cmd, idx) => ({
            operation_index: idx,
            command: cmd,
            status: 'applied',
          })),
        })),
      });
    }

    // Artifact single download
    const singleDlMatch = sub.match(/^\/tasks\/([^/]+)\/artifacts\/(.+)\/download$/);
    if (method === 'GET' && singleDlMatch) {
      const task = this.tasks.get(decodeURIComponent(singleDlMatch[1]));
      const artifactPath = singleDlMatch[2].split('/').map(decodeURIComponent).join('/');
      const artifact = task?.artifacts.get(artifactPath);
      if (!artifact) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Artifact not found.' });
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(artifact.content);
      return;
    }

    // Artifacts ZIP download
    const zipDlMatch = sub.match(/^\/tasks\/([^/]+)\/artifacts\/download$/);
    if (method === 'GET' && zipDlMatch) {
      const task = this.tasks.get(decodeURIComponent(zipDlMatch[1]));
      if (!task) {
        return sendJson(res, 404, { code: 'NOT_FOUND', detail: 'Task not found.' });
      }
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(Buffer.from('PK\x03\x04fake-zip'));
      return;
    }

    return sendJson(res, 404, { code: 'NOT_FOUND', detail: `Unhandled ${method} ${pathname}` });
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readAll(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(
  contentType: string,
  body: Buffer,
): { fields: Record<string, string>; fileBytes: Buffer } {
  const match = contentType.match(/boundary=([^\s;]+)/);
  if (!match) {
    return { fields: {}, fileBytes: Buffer.alloc(0) };
  }
  const delimiter = Buffer.from(`--${match[1]}`);
  const fields: Record<string, string> = {};
  let fileBytes: Buffer = Buffer.alloc(0);

  let pos = body.indexOf(delimiter);
  while (pos >= 0) {
    const start = pos + delimiter.length;
    if (body.subarray(start, start + 2).toString('ascii') === '--') {
      break;
    }
    const next = body.indexOf(delimiter, start);
    if (next < 0) {
      break;
    }
    const part = body.subarray(start + 2, next - 2); // strip leading \r\n and trailing \r\n
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const data = part.subarray(headerEnd + 4);
      const nameMatch = headers.match(/name="([^"]+)"/);
      if (nameMatch) {
        if (nameMatch[1] === 'file') {
          fileBytes = Buffer.from(data);
        } else {
          fields[nameMatch[1]] = data.toString('utf8');
        }
      }
    }
    pos = next;
  }
  return { fields, fileBytes };
}
