// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CursorMcpConfig,
  CursorMcpConfigError,
  MCP_SERVER_NAME,
} from '../src/core/mcp/cursorMcpConfig.js';
import type { McpServerConfig } from '../src/core/mcp/mcpAccess.js';
import { ProjectFolder } from '../src/core/workspace/projectFolder.js';

describe('CursorMcpConfig (.cursor/mcp.json)', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-cursor-mcp-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const sampleServer = (token = 'secret-1'): McpServerConfig => ({
    url: 'https://dm.example.com/api/v2/mcp/projects/proj-1',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-DATAMIMIC-Client-Binding': 'dm-agent-1234',
    },
    expiresAt: new Date('2026-12-09T10:00:00Z'),
  });

  it('never syncs .cursor paths to the DATAMIMIC Platform', () => {
    expect(ProjectFolder.isSynced('.cursor/mcp.json')).toBe(false);
    expect(ProjectFolder.isSynced('.cursor/.gitignore')).toBe(false);
  });

  it('writes Git-ignored managed entry, rotates token, and removes everything cleanly on unregister', () => {
    const config = new CursorMcpConfig(tempRoot);
    config.register(sampleServer('tok-1'));

    const mcpFile = path.join(tempRoot, '.cursor', 'mcp.json');
    const ignoreFile = path.join(tempRoot, '.cursor', '.gitignore');
    expect(fs.existsSync(mcpFile)).toBe(true);
    expect(fs.readFileSync(ignoreFile, 'utf8')).toContain('/mcp.json');

    const parsed = JSON.parse(fs.readFileSync(mcpFile, 'utf8')) as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
    };
    expect(parsed.mcpServers[MCP_SERVER_NAME].url).toBe(sampleServer().url);
    expect(parsed.mcpServers[MCP_SERVER_NAME].headers.Authorization).toBe('Bearer tok-1');
    expect(parsed.mcpServers[MCP_SERVER_NAME].headers['X-DATAMIMIC-Managed-By']).toBe('datamimic-vscode');

    // Rotation overwrites our own managed entry
    config.register(sampleServer('tok-2'));
    const rotated = JSON.parse(fs.readFileSync(mcpFile, 'utf8')) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    };
    expect(rotated.mcpServers[MCP_SERVER_NAME].headers.Authorization).toBe('Bearer tok-2');

    // Unregister deletes our entry, the empty file, our ignore block, and empty .cursor dir
    config.unregister();
    expect(fs.existsSync(mcpFile)).toBe(false);
    expect(fs.existsSync(ignoreFile)).toBe(false);
    expect(fs.existsSync(path.join(tempRoot, '.cursor'))).toBe(false);
  });

  it('preserves user MCP entries and refuses to overwrite a user-owned datamimic-platform entry', () => {
    const cursorDir = path.join(tempRoot, '.cursor');
    const mcpFile = path.join(cursorDir, 'mcp.json');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({ mcpServers: { other: { url: 'https://other.example/mcp' } } }),
      'utf8',
    );

    const config = new CursorMcpConfig(tempRoot);
    config.register(sampleServer('tok-1'));
    config.unregister();

    const remaining = JSON.parse(fs.readFileSync(mcpFile, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(remaining.mcpServers.other).toEqual({ url: 'https://other.example/mcp' });
    expect(remaining.mcpServers[MCP_SERVER_NAME]).toBeUndefined();

    // User-owned datamimic-platform entry must not be overwritten
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { url: 'https://custom.example/mcp' } } }),
      'utf8',
    );
    expect(() => config.register(sampleServer('tok-2'))).toThrow(CursorMcpConfigError);
  });

  it('excludes via .git/info/exclude inside a Git repository and refuses Git-tracked .cursor/mcp.json', () => {
    execFileSync('git', ['init'], { cwd: tempRoot, stdio: 'ignore' });
    const config = new CursorMcpConfig(tempRoot);
    config.register(sampleServer('tok-1'));

    const excludeFile = path.join(tempRoot, '.git', 'info', 'exclude');
    expect(fs.readFileSync(excludeFile, 'utf8')).toContain('/.cursor/mcp.json');
    config.unregister();

    // If user explicitly tracks .cursor/mcp.json, refuse to write tokens into it
    const mcpFile = path.join(tempRoot, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(mcpFile, '{"mcpServers":{}}\n', 'utf8');
    execFileSync('git', ['add', '-f', '.cursor/mcp.json'], { cwd: tempRoot, stdio: 'ignore' });
    expect(() => config.register(sampleServer('tok-2'))).toThrow(/tracked by Git/);
  });

  it('refuses symlinked .cursor directory or mcp.json file', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-outside-'));
    try {
      fs.symlinkSync(outside, path.join(tempRoot, '.cursor'));
      const config = new CursorMcpConfig(tempRoot);
      expect(() => config.register(sampleServer('tok-1'))).toThrow(/symbolic link/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
