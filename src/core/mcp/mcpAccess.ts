// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sleep } from '../asyncUtils.js';
import { isProcessAlive } from '../fsUtils.js';
import {
  PlatformErrorCode,
  PlatformException,
  PlatformHeader,
  type PlatformHttp,
  type PlatformOrigin,
  encodePath,
  encodeQueryValue,
  isTransientError,
} from '../platformHttp.js';
import { parsePlatformInstant } from '../platformTime.js';
import type { PlatformUser } from '../sessionService.js';

export const MCP_RENEWAL_MARGIN_MS = 4 * 60 * 60 * 1_000;
const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1_000;
const ALLOWED_ROLES = new Set(['viewer', 'runner', 'editor']);
const ROLE_PRIORITY = ['editor', 'runner', 'viewer'] as const;

export interface ProjectToken {
  readonly name: string;
  readonly secret: string;
  readonly expirationDate: string;
}

interface StoredCredentials {
  active?: ProjectToken | null;
  pending?: ProjectToken | null;
}

interface TokenMetadata {
  name: string;
  expiration_date: string;
}

interface TokenCreated {
  name: string;
  token: string;
  expiration_date: string;
}

interface TokenAccessResponse {
  assignable_token_roles: string[];
}

export interface McpCredentialStore {
  load(key: string): Promise<string | undefined> | string | undefined;
  save(key: string, value: string): Promise<void> | void;
}

export class McpCredentialLockTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for the MCP credential lock.');
    this.name = 'McpCredentialLockTimeoutError';
  }
}

/** Serializes MCP token rotations across VS Code windows sharing the same local setup. */
export class McpCredentialLock {
  private readonly inProcess = new Set<string>();

  constructor(
    private readonly directory: string,
    private readonly timeoutMs: number = 3 * 60_000,
  ) {}

  async withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    fs.mkdirSync(this.directory, { recursive: true });
    const lockFile = path.join(this.directory, `${key}.lock`);
    const deadline = Date.now() + this.timeoutMs;
    const token = randomUUID();

    while (true) {
      if (!this.inProcess.has(key)) {
        try {
          const fd = fs.openSync(lockFile, 'wx', 0o600);
          try {
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }), 'utf8');
          } finally {
            fs.closeSync(fd);
          }
          this.inProcess.add(key);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            this.cleanupStaleLock(lockFile);
          } else {
            throw error;
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new McpCredentialLockTimeoutError();
      }
      await sleep(25);
    }

    try {
      return await action();
    } finally {
      this.inProcess.delete(key);
      try {
        const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { token?: string };
        if (parsed.token === token) {
          fs.unlinkSync(lockFile);
        }
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  private cleanupStaleLock(lockFile: string): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid?: number };
      if (!parsed.pid || !isProcessAlive(parsed.pid)) {
        fs.unlinkSync(lockFile);
      }
    } catch {
      // Another process may be writing or deleting the lock right now.
    }
  }
}

export class ProjectTokensApi {
  constructor(private readonly http: PlatformHttp) {}

  boundTo(origin: PlatformOrigin): ProjectTokensApi {
    return new ProjectTokensApi(this.http.pinnedTo(origin));
  }

  assertCurrent(): void {
    this.http.assertCurrentSession();
  }

  async accountId(): Promise<number> {
    const user = await this.http.getJson<PlatformUser>('/api/v2/me');
    return user.id;
  }

  async roles(projectId: string): Promise<string[]> {
    const response = await this.http.getJson<TokenAccessResponse>(
      `/api/v2/projects/${encodeQueryValue(projectId)}/access`,
    );
    const roles = response?.assignable_token_roles;
    if (!Array.isArray(roles) || !roles.every((role) => ALLOWED_ROLES.has(role))) {
      throw new Error('The platform returned an unknown token role.');
    }
    return roles;
  }

  async list(projectId: string): Promise<Map<string, Date>> {
    const list = await this.http.getJson<TokenMetadata[]>(this.base(projectId));
    if (!Array.isArray(list)) {
      throw new Error('The platform returned an invalid token list.');
    }
    const map = new Map<string, Date>();
    for (const item of list) {
      if (!item || typeof item.name !== 'string' || typeof item.expiration_date !== 'string') {
        throw new Error('The platform returned an invalid token entry.');
      }
      map.set(item.name, parsePlatformInstant(item.expiration_date));
    }
    return map;
  }

  async create(projectId: string, name: string, expiresAt: Date, role: string): Promise<ProjectToken> {
    const created = await this.http.postJson<TokenCreated>(this.base(projectId), {
      name,
      role,
      expiration_date: expiresAt.toISOString(),
    });
    if (
      !created ||
      typeof created.name !== 'string' ||
      typeof created.expiration_date !== 'string' ||
      typeof created.token !== 'string' ||
      !created.token.trim()
    ) {
      throw new Error('The platform returned an invalid token.');
    }
    return {
      name: created.name,
      secret: created.token,
      expirationDate: created.expiration_date,
    };
  }

  async delete(projectId: string, name: string): Promise<void> {
    try {
      await this.http.send('DELETE', `${this.base(projectId)}/${encodePath(name)}`);
    } catch (error) {
      if (error instanceof PlatformException && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  private base(projectId: string): string {
    return `/api/v2/projects/${encodeQueryValue(projectId)}/project-access-tokens`;
  }
}

export interface McpServerConfig {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/**
 * Manages create-only short-lived project access tokens for VS Code MCP agents.
 * Saves new secrets before publication and revokes replaced tokens only after publication succeeds.
 */
export class McpAccess {
  constructor(
    private readonly tokens: ProjectTokensApi,
    private readonly productCode: string,
    private readonly store: McpCredentialStore,
    private readonly lock: McpCredentialLock,
    private readonly warning: (message: string) => void = () => {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  async publish(
    origin: PlatformOrigin,
    projectId: string,
    setup: string,
    publishFn: (server: McpServerConfig) => Promise<void> | void = () => {},
  ): Promise<McpServerConfig> {
    const api = this.tokens.boundTo(origin);
    const account = await api.accountId();
    const key = digest(JSON.stringify([this.productCode, origin.value, String(account), projectId, setup]));

    return this.lock.withLock(key, async () => {
      api.assertCurrent();
      const raw = await this.store.load(key);
      const stored = decodeCredentials(raw);
      const allowedRoles = await api.roles(projectId);
      const role = ROLE_PRIORITY.find((candidate) => allowedRoles.includes(candidate));
      if (!role) {
        throw new Error('Your project access does not allow MCP token creation. Review your permissions and reconnect.');
      }

      const metadata = await api.list(projectId);
      const nowMs = this.now().getTime();
      const active = stored.active ?? null;
      if (
        active &&
        !stored.pending &&
        parsePlatformInstant(active.expirationDate).getTime() > nowMs &&
        !metadata.has(active.name)
      ) {
        await this.store.save(key, JSON.stringify({}));
        throw new Error('The MCP token was revoked. Reconnect to create a replacement.');
      }

      const renewalCutoff = nowMs + MCP_RENEWAL_MARGIN_MS;
      const candidates = [stored.pending, active].filter((t): t is ProjectToken => Boolean(t));
      let credential = candidates.find((candidate) => {
        if (!candidate.secret.trim()) {
          return false;
        }
        const localExp = parsePlatformInstant(candidate.expirationDate).getTime();
        const remoteExp = metadata.get(candidate.name)?.getTime();
        return localExp > renewalCutoff && remoteExp !== undefined && remoteExp > renewalCutoff;
      });

      if (!credential) {
        credential = await this.createToken(api, projectId, key, role, nowMs);
        try {
          await this.store.save(key, JSON.stringify({ ...stored, pending: credential } satisfies StoredCredentials));
        } catch (error) {
          await this.revoke(api, projectId, credential);
          throw error;
        }
      }

      const server: McpServerConfig = {
        url: `${origin.value}/api/v2/mcp/projects/${encodeQueryValue(projectId)}`,
        headers: {
          [PlatformHeader.AUTHORIZATION]: `Bearer ${credential.secret}`,
          [PlatformHeader.CLIENT_BINDING]: `dm-agent-${key.slice(0, 32)}`,
        },
        expiresAt: parsePlatformInstant(credential.expirationDate),
      };

      api.assertCurrent();
      await publishFn(server);

      try {
        await this.store.save(key, JSON.stringify({ active: credential } satisfies StoredCredentials));
      } catch {
        this.warning('MCP is configured, but saving its credential state failed. The saved secret is retained.');
        return server;
      }

      const toRevoke = [stored.active, stored.pending].filter(
        (t): t is ProjectToken => Boolean(t) && t!.name !== credential!.name,
      );
      for (const oldToken of toRevoke) {
        await this.revoke(api, projectId, oldToken);
      }
      return server;
    });
  }

  private async createToken(
    api: ProjectTokensApi,
    projectId: string,
    key: string,
    role: string,
    nowMs: number,
  ): Promise<ProjectToken> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const name = `dm-vs-${key.slice(0, 16)}-${randomUUID()}`;
        return await api.create(projectId, name, new Date(nowMs + TOKEN_LIFETIME_MS), role);
      } catch (error) {
        const isNameConflict =
          error instanceof PlatformException &&
          error.status === 409 &&
          error.code === PlatformErrorCode.TOKEN_NAME_CONFLICT;
        if (!isNameConflict || attempt === 2) {
          throw error;
        }
      }
    }
    throw new Error('Token creation attempts exhausted.');
  }

  private async revoke(api: ProjectTokensApi, projectId: string, token: ProjectToken): Promise<void> {
    try {
      await api.delete(projectId, token.name);
    } catch {
      this.warning('An unused MCP token could not be revoked. It will expire automatically.');
    }
  }
}

export function isRetryableMcpError(error: unknown): boolean {
  if (error instanceof McpCredentialLockTimeoutError || isTransientError(error)) {
    return true;
  }
  return error instanceof PlatformException && (error.status === 408 || error.status === 429 || error.status >= 500);
}

/**
 * Computes the next MCP token renewal or transient failure retry delay (at most 17 retries: 5m, 10m, 15m...).
 */
export class McpRenewalSchedule {
  private static readonly MAX_RETRIES = 17;
  private failures = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  reset(): void {
    this.failures = 0;
  }

  next(outcome: { server: McpServerConfig | null; retryable: boolean }): number | null {
    if (outcome.server) {
      this.failures = 0;
      const delayMs = outcome.server.expiresAt.getTime() - MCP_RENEWAL_MARGIN_MS - this.now().getTime();
      return Math.max(1_000, delayMs);
    }
    if (!outcome.retryable || this.failures >= McpRenewalSchedule.MAX_RETRIES) {
      return null;
    }
    const count = this.failures;
    this.failures = count + 1;
    const minutes = Math.min(5 * Math.pow(2, count), 15);
    return minutes * 60_000;
  }
}

function decodeCredentials(raw: string | undefined): StoredCredentials {
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw) as StoredCredentials;
  } catch {
    return {};
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}
