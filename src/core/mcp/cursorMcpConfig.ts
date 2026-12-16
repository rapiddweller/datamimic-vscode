// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmdir, safeUnlink, writeAtomically } from '../platform/index.js';
import type { McpServerConfig } from './mcpAccess.js';

export const MCP_SERVER_NAME = 'datamimic-platform';
const SERVERS_KEY = 'mcpServers';
const MANAGED_HEADER = 'X-DATAMIMIC-Managed-By';
const MANAGED_BY = 'datamimic-vscode';

const CONFIG_REL = '.cursor/mcp.json';
const TEMP_REL = '.cursor/.datamimic-tmp';
const LOCAL_IGNORE_BLOCK =
  '# DATAMIMIC VS Code MCP\n/mcp.json\n/.datamimic-tmp\n# End DATAMIMIC VS Code MCP\n';

export class CursorMcpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CursorMcpConfigError';
  }
}

/**
 * Safely manages ONLY the `datamimic-platform` entry in `<projectDir>/.cursor/mcp.json`.
 * Refuses symlinks and Git-tracked files, excludes the file from Git before writing,
 * writes atomically with 0600 permissions, and removes only its exact managed entry on unregister.
 */
export class CursorMcpConfig {
  private readonly rootDir: string;
  private readonly configFile: string;
  private readonly tempDir: string;
  private readonly localIgnore: string;
  private managedServer: McpServerConfig | null = null;

  constructor(
    private readonly projectDir: string,
    private readonly gitBinary: string = 'git',
  ) {
    const base = path.resolve(projectDir);
    this.rootDir = path.join(base, '.cursor');
    this.configFile = path.join(base, CONFIG_REL);
    this.tempDir = path.join(base, TEMP_REL);
    this.localIgnore = path.join(this.rootDir, '.gitignore');
  }

  register(server: McpServerConfig): void {
    if (this.pathHasSymbolicLink()) {
      throw new CursorMcpConfigError(
        `Cursor: ${CONFIG_REL} or its parent is a symbolic link, so the DATAMIMIC configuration was not written.`,
      );
    }
    if (this.isTrackedByGit(CONFIG_REL)) {
      throw new CursorMcpConfigError(
        `Cursor: ${CONFIG_REL} is tracked by Git, so the extension leaves it unchanged.`,
      );
    }

    const rootObj = this.readConfig();
    const servers = this.extractServers(rootObj);
    const existing = servers[MCP_SERVER_NAME];
    if (existing !== undefined && !isManagedEntry(existing, server.url)) {
      throw new CursorMcpConfigError(
        `Cursor: ${MCP_SERVER_NAME} already exists in ${CONFIG_REL} and is not managed by this extension.`,
      );
    }

    // Ensure Git ignores the token-bearing file before the first write.
    this.excludeFromGit(CONFIG_REL);
    this.excludeFromGit(TEMP_REL);

    const nextServers = {
      ...servers,
      [MCP_SERVER_NAME]: buildManagedEntry(server),
    };
    this.writeServers(rootObj, nextServers);
    this.managedServer = server;
  }

  /** Removes only the exact entry registered by this instance; preserves user entries and unrelated files. */
  unregister(): void {
    if (this.pathHasSymbolicLink() || this.isTrackedByGit(CONFIG_REL)) {
      return;
    }
    const server = this.managedServer;
    if (!server) {
      return;
    }
    this.managedServer = null;

    let rootObj: Record<string, unknown>;
    try {
      rootObj = this.readConfig();
    } catch {
      return;
    }
    const servers = this.extractServers(rootObj);
    const current = servers[MCP_SERVER_NAME];
    if (!current || !isExactManagedEntry(current, server)) {
      return;
    }

    const remaining = { ...servers };
    delete remaining[MCP_SERVER_NAME];
    this.writeServers(rootObj, remaining);
  }

  private readConfig(): Record<string, unknown> {
    if (!fs.existsSync(this.configFile)) {
      return {};
    }
    const content = fs.readFileSync(this.configFile, 'utf8');
    if (!content.trim()) {
      return {};
    }
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CursorMcpConfigError(`Cursor: ${CONFIG_REL} does not contain a JSON object.`);
    }
    return parsed as Record<string, unknown>;
  }

  private extractServers(rootObj: Record<string, unknown>): Record<string, unknown> {
    const raw = rootObj[SERVERS_KEY];
    if (raw === undefined) {
      return {};
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CursorMcpConfigError(`Cursor: "${SERVERS_KEY}" in ${CONFIG_REL} is not an object.`);
    }
    return { ...(raw as Record<string, unknown>) };
  }

  private writeServers(rootObj: Record<string, unknown>, servers: Record<string, unknown>): void {
    const others = { ...rootObj };
    delete others[SERVERS_KEY];

    if (Object.keys(servers).length === 0 && Object.keys(others).length === 0) {
      safeUnlink(this.configFile);
      this.removeLocalIgnoreBlock();
      safeRmdir(this.tempDir);
      safeRmdir(this.rootDir);
      return;
    }

    const output = `${JSON.stringify({ ...others, [SERVERS_KEY]: servers }, null, 2)}\n`;
    writeAtomically(this.configFile, output, this.tempDir, 0o600);
  }

  private excludeFromGit(relativePath: string): void {
    if (this.excludeInGitInfo(relativePath)) {
      return;
    }
    const current = fs.existsSync(this.localIgnore) ? fs.readFileSync(this.localIgnore, 'utf8') : '';
    if (current.includes(LOCAL_IGNORE_BLOCK)) {
      return;
    }
    fs.mkdirSync(path.dirname(this.localIgnore), { recursive: true });
    const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n';
    fs.writeFileSync(this.localIgnore, `${current}${sep}${LOCAL_IGNORE_BLOCK}`, 'utf8');
  }

  private removeLocalIgnoreBlock(): void {
    if (!fs.existsSync(this.localIgnore)) {
      return;
    }
    const current = fs.readFileSync(this.localIgnore, 'utf8');
    const remaining = current.replace(LOCAL_IGNORE_BLOCK, '');
    if (remaining === current) {
      return;
    }
    if (!remaining) {
      safeUnlink(this.localIgnore);
    } else {
      fs.writeFileSync(this.localIgnore, remaining, 'utf8');
    }
  }

  private pathHasSymbolicLink(): boolean {
    const candidates = [this.rootDir, this.tempDir, this.configFile, this.localIgnore];
    return candidates.some((candidate) => {
      try {
        return fs.lstatSync(candidate).isSymbolicLink();
      } catch {
        return false;
      }
    });
  }

  private findGitRoot(): string | null {
    let dir = path.resolve(this.projectDir);
    while (true) {
      const marker = path.join(dir, '.git');
      try {
        const stat = fs.lstatSync(marker);
        if (stat.isDirectory() || stat.isFile()) {
          return dir;
        }
      } catch {
        // Keep walking upward.
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        return null;
      }
      dir = parent;
    }
  }

  private isTrackedByGit(relativePath: string): boolean {
    const root = this.findGitRoot();
    if (!root) {
      return false;
    }
    const res = spawnSync(this.gitBinary, ['ls-files', '--error-unmatch', relativePath], {
      cwd: this.projectDir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (res.error) {
      throw new CursorMcpConfigError(
        `DATAMIMIC MCP: cannot determine whether ${relativePath} is tracked because Git failed: ${res.error.message}`,
      );
    }
    if (res.status === 0) {
      return true;
    }
    if (res.status === 1) {
      return false;
    }
    throw new CursorMcpConfigError(
      `DATAMIMIC MCP: cannot determine whether ${relativePath} is tracked: ${res.stderr?.trim() || `exit ${res.status}`}`,
    );
  }

  private excludeInGitInfo(relativePath: string): boolean {
    const root = this.findGitRoot();
    if (!root) {
      return false;
    }
    const marker = path.join(root, '.git');
    let excludeFile: string;
    if (fs.lstatSync(marker).isDirectory()) {
      excludeFile = path.join(marker, 'info', 'exclude');
    } else {
      const res = spawnSync(this.gitBinary, ['rev-parse', '--git-path', 'info/exclude'], {
        cwd: this.projectDir,
        encoding: 'utf8',
        timeout: 30_000,
      });
      if (res.error || res.status !== 0) {
        throw new CursorMcpConfigError('DATAMIMIC MCP: cannot locate Git local exclude file.');
      }
      const raw = res.stdout.trim();
      excludeFile = path.isAbsolute(raw) ? raw : path.resolve(this.projectDir, raw);
    }

    const target = path.resolve(this.projectDir, relativePath);
    const rel = path.relative(root, target).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new CursorMcpConfigError(`${target} is outside Git work tree ${root}.`);
    }
    const pattern = `/${rel}`;
    const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (current.split(/\r?\n/).some((line) => line.trim() === pattern)) {
      return true;
    }
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n';
    fs.writeFileSync(excludeFile, `${current}${sep}${pattern}\n`, 'utf8');
    return true;
  }
}

function buildManagedEntry(server: McpServerConfig): Record<string, unknown> {
  return {
    url: server.url,
    headers: {
      ...server.headers,
      [MANAGED_HEADER]: MANAGED_BY,
    },
  };
}

function isManagedEntry(entry: unknown, expectedUrl: string): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  if (obj.url !== expectedUrl) {
    return false;
  }
  const headers = obj.headers;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return false;
  }
  const h = headers as Record<string, unknown>;
  return (
    typeof h.Authorization === 'string' &&
    h.Authorization.startsWith('Bearer ') &&
    h[MANAGED_HEADER] === MANAGED_BY
  );
}

function isExactManagedEntry(entry: unknown, server: McpServerConfig): boolean {
  if (!isManagedEntry(entry, server.url)) {
    return false;
  }
  const headers = (entry as { headers: Record<string, unknown> }).headers;
  const withoutTag: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k !== MANAGED_HEADER) {
      withoutTag[k] = v;
    }
  }
  const expectedKeys = Object.keys(server.headers);
  const actualKeys = Object.keys(withoutTag);
  if (expectedKeys.length !== actualKeys.length) {
    return false;
  }
  return expectedKeys.every((k) => withoutTag[k] === server.headers[k]);
}
