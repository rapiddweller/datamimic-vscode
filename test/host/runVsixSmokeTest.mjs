// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const VSCODE_VERSION = '1.101.0';

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-vsix-'));
  const outDir = path.join(tempRoot, 'out');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const userDataDir = path.join(tempRoot, 'user-data');
  const extensionsDir = path.join(tempRoot, 'extensions');
  const dummyDevDir = path.join(tempRoot, 'empty-dev');

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.mkdirSync(dummyDevDir, { recursive: true });

  try {
    let vsixPath = process.env.VSIX_PATH ? path.resolve(ROOT, process.env.VSIX_PATH) : '';
    if (!vsixPath || !fs.existsSync(vsixPath)) {
      vsixPath = path.join(tempRoot, 'datamimic-vscode-test.vsix');
      const pkg = cp.spawnSync('npx', ['vsce', 'package', '--no-dependencies', '-o', vsixPath], {
        cwd: ROOT,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
      if (pkg.status !== 0) {
        throw new Error(`vsce package failed with exit code ${pkg.status}`);
      }
    }

    const extensionTestsPath = path.join(outDir, 'vsixSuite.cjs');
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'test/host/vsixSuite.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      outfile: extensionTestsPath,
      external: ['vscode'],
    });

    delete process.env.ELECTRON_RUN_AS_NODE;
    const vscodeExecutablePath = await downloadAndUnzipVSCode(VSCODE_VERSION);
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
    const filteredCliArgs = cliArgs.filter((arg) => !arg.startsWith('--extensions-dir') && !arg.startsWith('--user-data-dir'));
    const install = cp.spawnSync(
      cli,
      [
        ...filteredCliArgs,
        '--user-data-dir',
        userDataDir,
        '--extensions-dir',
        extensionsDir,
        '--install-extension',
        vsixPath,
        '--force',
      ],
      { stdio: 'inherit', shell: process.platform === 'win32' },
    );
    if (install.status !== 0) {
      throw new Error(`Installing VSIX failed with exit code ${install.status}`);
    }

    let timeoutHandle;
    try {
      await Promise.race([
        runTests({
          vscodeExecutablePath,
          extensionDevelopmentPath: dummyDevDir,
          extensionTestsPath,
          launchArgs: [
            workspaceDir,
            '--user-data-dir',
            userDataDir,
            '--extensions-dir',
            extensionsDir,
            '--disable-workspace-trust',
            '--no-sandbox',
            '--disable-gpu',
            '--disable-dev-shm-usage',
          ],
        }),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Installed VSIX smoke test timed out after 90s')), 90_000);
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
