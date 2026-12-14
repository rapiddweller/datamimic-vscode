// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');

function walkTsFiles(dir: string): string[] {
  const result: string[] = [];
  if (!fs.existsSync(dir)) {
    return result;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      result.push(full);
    }
  }
  return result;
}

describe('Architecture dependency rules', () => {
  it('src/core never imports vscode or src/ide', () => {
    const coreFiles = walkTsFiles(path.join(ROOT, 'src', 'core'));
    expect(coreFiles.length).toBeGreaterThan(10);
    for (const file of coreFiles) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${path.relative(ROOT, file)} must not import vscode`).not.toMatch(
        /from\s+['"]vscode['"]|require\(['"]vscode['"]\)/,
      );
      expect(text, `${path.relative(ROOT, file)} must not import src/ide`).not.toMatch(/from\s+['"][^'"]*\/ide\//);
    }
  });

  it('only creationCommands.ts imports core/creation/container', () => {
    const allowed = path.join(ROOT, 'src', 'ide', 'creation', 'creationCommands.ts');
    expect(fs.existsSync(allowed)).toBe(true);

    const allSrcFiles = walkTsFiles(path.join(ROOT, 'src'));
    for (const file of allSrcFiles) {
      if (file === allowed || file.startsWith(path.join(ROOT, 'src', 'core', 'creation', 'container'))) {
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${path.relative(ROOT, file)} must not import creation/container`).not.toMatch(
        /creation\/container\//,
      );
    }
  });

  it('street and truck never name a flow or file extension literal', () => {
    const files = [
      ...walkTsFiles(path.join(ROOT, 'src', 'core', 'creation', 'street')),
      ...walkTsFiles(path.join(ROOT, 'src', 'ide', 'creation', 'truck')),
    ];
    expect(files.length).toBe(3);
    const forbidden = [
      /['"]\.xml['"]/,
      /['"]\.json['"]/,
      /['"]\.csv['"]/,
      /['"]\.xlsm['"]/,
      /['"]\.ama['"]/,
      /['"]\.opctl\.csv['"]/,
      /['"]\.ent\.csv['"]/,
      /templateFlows|modelFlows|migrationFlows/,
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(text, `${path.relative(ROOT, file)} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('creation containers perform no filesystem or network I/O', () => {
    const containerFiles = walkTsFiles(path.join(ROOT, 'src', 'core', 'creation', 'container'));
    expect(containerFiles.length).toBe(4);
    for (const file of containerFiles) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${path.relative(ROOT, file)} must not import node:fs`).not.toMatch(/node:fs/);
      expect(text, `${path.relative(ROOT, file)} must not call fetch`).not.toMatch(/\bfetch\s*\(/);
    }
  });

  it('package.json manifest contributions match extension registrations', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      publisher: string;
      name: string;
      icon: string;
      contributes: {
        commands: Array<{ command: string }>;
        mcpServerDefinitionProviders: Array<{ id: string }>;
      };
    };
    expect(pkg.publisher).toBe('rapiddweller');
    expect(pkg.name).toBe('datamimic-vscode');
    expect(fs.existsSync(path.join(ROOT, pkg.icon))).toBe(true);

    const compositionSrc = fs.readFileSync(path.join(ROOT, 'src', 'ide', 'composition.ts'), 'utf8');
    for (const cmd of pkg.contributes.commands) {
      expect(compositionSrc, `Command ${cmd.command} must be registered in composition.ts`).toContain(`'${cmd.command}'`);
    }
    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'ide', 'mcpProvider.ts'), 'utf8');
    for (const provider of pkg.contributes.mcpServerDefinitionProviders) {
      expect(mcpSrc).toContain(`'${provider.id}'`);
    }
  });

  it('production consumers outside src/core/workspace use only the workspace index and never access session internals', () => {
    const workspaceDir = path.join(ROOT, 'src', 'core', 'workspace');
    const allSrcFiles = walkTsFiles(path.join(ROOT, 'src'));
    for (const file of allSrcFiles) {
      if (file.startsWith(workspaceDir)) {
        continue;
      }
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must import Workspace APIs via core/workspace/index.js`).not.toMatch(
        /from\s+['"][^'"]*workspace\/(?!index\.js['"])[^'"]+['"]/,
      );
      expect(text, `${rel} must not access internal workspace collaborators`).not.toMatch(
        /\.session\.(sync|locks|saver|bases|folder)\b/,
      );
    }
  });

  it('IDE adapters delegate workspace claim and session lifecycle to WorkspaceManager', () => {
    const ideFiles = walkTsFiles(path.join(ROOT, 'src', 'ide'));
    for (const file of ideFiles) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must not call claimForSync directly`).not.toMatch(/\.claimForSync\s*\(/);
      expect(text, `${rel} must not construct WorkspaceSession directly`).not.toMatch(/\bnew\s+WorkspaceSession\b/);
    }
  });

  it('consumers outside src/core/generation use only the generation index and never construct GenerationRun', () => {
    const generationDir = path.join(ROOT, 'src', 'core', 'generation');
    const allSrcFiles = walkTsFiles(path.join(ROOT, 'src'));
    for (const file of allSrcFiles) {
      if (file.startsWith(generationDir)) {
        continue;
      }
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must import Generation APIs via core/generation/index.js`).not.toMatch(
        /from\s+['"][^'"]*core\/generation\/(?!index\.js['"])[^'"]+['"]/,
      );
      expect(text, `${rel} must observe runs through GenerationRunRegistry`).not.toMatch(/\bnew\s+GenerationRun\b/);
    }
  });

  it('generation IDE adapters do not depend on EditingController', () => {
    const genIdeFiles = walkTsFiles(path.join(ROOT, 'src', 'ide', 'generation'));
    expect(genIdeFiles.length).toBeGreaterThan(0);
    for (const file of genIdeFiles) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must not import editingController`).not.toMatch(/editingController/);
    }
  });

  it('production consumers outside src/core/generation use only the generation index and never access raw GenerationApi', () => {
    const genCoreDir = path.join(ROOT, 'src', 'core', 'generation');
    const allSrcFiles = walkTsFiles(path.join(ROOT, 'src'));
    for (const file of allSrcFiles) {
      if (file.startsWith(genCoreDir)) {
        continue;
      }
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must import Generation APIs via core/generation/index.js`).not.toMatch(
        /from\s+['"][^'"]*core\/generation\/(?!index\.js['"])[^'"]+['"]/,
      );
      expect(text, `${rel} must not access raw GenerationApi`).not.toMatch(/\bGenerationApi\b/);
    }
  });

  it('consumers outside src/core/lsp use only the lsp index and never touch the stream bridge or reconnector', () => {
    const lspCoreDir = path.join(ROOT, 'src', 'core', 'lsp');
    for (const file of walkTsFiles(path.join(ROOT, 'src'))) {
      if (file.startsWith(lspCoreDir)) {
        continue;
      }
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must import LSP APIs via core/lsp/index.js`).not.toMatch(
        /from\s+['"][^'"]*core\/lsp\/(?!index\.js['"])[^'"]+['"]/,
      );
    }
  });

  it('consumers outside src/core/mcp use only the mcp index and never touch tokens or the Cursor writer', () => {
    const mcpCoreDir = path.join(ROOT, 'src', 'core', 'mcp');
    for (const file of walkTsFiles(path.join(ROOT, 'src'))) {
      if (file.startsWith(mcpCoreDir)) {
        continue;
      }
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must import MCP APIs via core/mcp/index.js`).not.toMatch(
        /from\s+['"][^'"]*core\/mcp\/(?!index\.js['"])[^'"]+['"]/,
      );
    }
  });

  it('broad DatamimicPlatformService locator is removed and UI adapters do not import raw platform transport/APIs', () => {
    expect(fs.existsSync(path.join(ROOT, 'src', 'ide', 'platformService.ts'))).toBe(false);

    const allowedRawPlatform = new Set([
      path.join(ROOT, 'src', 'ide', 'composition.ts'),
      path.join(ROOT, 'src', 'ide', 'platformSessionAdapter.ts'),
    ]);
    for (const file of walkTsFiles(path.join(ROOT, 'src', 'ide'))) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${rel} must not reference DatamimicPlatformService`).not.toMatch(/DatamimicPlatformService/);
      if (!allowedRawPlatform.has(file)) {
        expect(text, `${rel} must not import PlatformHttp/SessionService/AccountApi/ProjectsApi`).not.toMatch(
          /\b(PlatformHttp|SessionService|AccountApi|ProjectsApi)\b/,
        );
      }
    }
  });
});
