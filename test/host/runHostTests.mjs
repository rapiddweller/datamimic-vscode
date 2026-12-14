// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const VSCODE_VERSION = '1.101.0';

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-host-'));
  const outDir = path.join(tempRoot, 'out');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const userDataDir = path.join(tempRoot, 'user-data');
  const extensionsDir = path.join(tempRoot, 'extensions');

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });

  try {
    const extensionTestsPath = path.join(outDir, 'suite.cjs');
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'test/host/suite.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      outfile: extensionTestsPath,
      external: ['vscode'],
    });

    delete process.env.ELECTRON_RUN_AS_NODE;
    const vscodeExecutablePath = await downloadAndUnzipVSCode(VSCODE_VERSION);
    let timeoutHandle;
    try {
      await Promise.race([
        runTests({
          vscodeExecutablePath,
          extensionDevelopmentPath: ROOT,
          extensionTestsPath,
          launchArgs: [
            workspaceDir,
            '--user-data-dir',
            userDataDir,
            '--extensions-dir',
            extensionsDir,
            '--disable-extensions',
            '--disable-workspace-trust',
            '--no-sandbox',
            '--disable-gpu',
            '--disable-dev-shm-usage',
          ],
        }),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('VS Code Extension Host tests timed out after 90s')), 90_000);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timeoutHandle);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
