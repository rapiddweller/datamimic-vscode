// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(ROOT, 'src');

type ModuleName = 'platform' | 'workspace' | 'generation' | 'creation' | 'lsp' | 'mcp';

interface ModuleSpec {
  readonly owner: string;
  readonly entry: string;
  readonly allowedDependencies: readonly ModuleName[];
  readonly publicExports: readonly string[];
  readonly forbiddenSignatureTypes: readonly string[];
}

/**
 * Authoritative module boundary contract for Epic #3.
 * Type definitions remain in TypeScript source files; this contract records owners,
 * allowed dependencies, exact public exports, and forbidden internal types.
 */
const MODULE_CONTRACT: Readonly<Record<ModuleName, ModuleSpec>> = {
  platform: {
    owner: 'SessionService / PlatformSessionAdapter',
    entry: 'src/core/platform/index.ts',
    allowedDependencies: [],
    publicExports: [
      'AccountApi',
      'AuthSessionContext',
      'CancellationError',
      'DATAMIMIC_OAUTH_SCOPE',
      'NATIVE_CALLBACK_AUTHORITY',
      'NATIVE_CALLBACK_PATH',
      'OAuthGrant',
      'PlatformErrorCode',
      'PlatformException',
      'PlatformHeader',
      'PlatformHttp',
      'PlatformOrigin',
      'PlatformProject',
      'PlatformTransportPort',
      'PlatformUser',
      'ProjectRef',
      'ProjectsApi',
      'SessionExpiredException',
      'SessionService',
      'SessionStorage',
      'buildNativeOAuthRedirectUri',
      'buildOAuthAuthorizationUrl',
      'createFeatureTransport',
      'createOAuthState',
      'createPkcePair',
      'createProjectRef',
      'encodePath',
      'encodeQueryValue',
      'exchangeOAuthCode',
      'expectArray',
      'expectFiniteNumber',
      'expectNonEmptyString',
      'expectOptionalNullableString',
      'expectRecord',
      'expectString',
      'isTransientError',
      'parseProjectId',
      'projectRefsEqual',
      'registerOAuthClient',
    ],
    forbiddenSignatureTypes: ['StoredSession', 'IncomingHttpHeaders'],
  },
  workspace: {
    owner: 'WorkspaceManager / WorkspaceSession',
    entry: 'src/core/workspace/index.ts',
    allowedDependencies: ['platform'],
    publicExports: [
      'ConnectedWorkspace',
      'DetectedProjectFolder',
      'DocumentRef',
      'EditorSaveFailure',
      'EditorSavePort',
      'EditorSaveResult',
      'FileContent',
      'FileEvent',
      'FileNotice',
      'FileResolution',
      'FileState',
      'FileTemplate',
      'FlushOptions',
      'FlushResult',
      'FolderClaimError',
      'FolderClaimFailedError',
      'FolderIdentity',
      'FolderInUseError',
      'LocalEditor',
      'LockGrant',
      'LockProjection',
      'LocksApi',
      'OwnerRelation',
      'PreparedProjectFolder',
      'ProjectFolder',
      'StoredIdentityResult',
      'StreamState',
      'SyncClaim',
      'SyncIssue',
      'SyncedFileRef',
      'TreeEntry',
      'UploadFailure',
      'UploadFileType',
      'UploadState',
      'UploadStatus',
      'UploadTaskApi',
      'WorkspaceApi',
      'WorkspaceManager',
      'WorkspaceManagerOptions',
      'WorkspaceManagerUpdateListener',
      'WorkspacePathMapper',
      'WorkspacePort',
      'WorkspaceSession',
      'WorkspaceState',
      'WorkspaceStateListener',
      'WorkspaceTree',
      'WorkspaceUpdate',
      'WorkspaceUpdateListener',
      'WriteAccess',
      'parseProjectPath',
    ],
    forbiddenSignatureTypes: ['FileBases', 'FileSaver', 'LockService', 'ProjectSync', 'WorkspaceEventStream'],
  },
  generation: {
    owner: 'GenerationService / GenerationRunRegistry',
    entry: 'src/core/generation/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'DispatchResult',
      'EMPTY_COMMENT',
      'GenerationPanelMessage',
      'GenerationRunRegistry',
      'GenerationRunRegistryOptions',
      'GenerationService',
      'GenerationServiceOptions',
      'GenerationSnapshot',
      'GenerationSnapshotListener',
      'GenerationStartOptions',
      'GenerationTask',
      'GenerationTaskPage',
      'MAX_COMMENT_LENGTH',
      'MAX_PREVIEW_ROWS',
      'NotMatchedAction',
      'OPERATE_FORMATS',
      'ObservationEndedListener',
      'ObserveRunOptions',
      'ObservedGenerationRun',
      'OperateFormatSpec',
      'OperateOperation',
      'OperatePanelMessage',
      'OperateRequest',
      'OperateResponse',
      'OperateRow',
      'PreviewContent',
      'RunRef',
      'StartGenerationDecision',
      'StartGenerationInput',
      'StartGenerationResult',
      'TASK_TYPES',
      'TaskArtifact',
      'TaskComment',
      'TaskLog',
      'TaskObservation',
      'TaskStatus',
      'TaskType',
      'areIssuesOverridable',
      'artifactSaveTarget',
      'artifactTarget',
      'decodeGenerationPanelMessage',
      'decodeOperatePanelMessage',
      'describeSyncIssues',
      'isSucceededStatus',
      'isTerminalStatus',
      'isValidArtifactPath',
      'operateCommand',
      'operateFormatOf',
      'renderOperateResponse',
      'runRefKey',
      'startGeneration',
    ],
    forbiddenSignatureTypes: ['GenerationApi', 'GenerationRun'],
  },
  creation: {
    owner: 'CreationService',
    entry: 'src/core/creation/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'ChoiceField',
      'ChoiceOption',
      'CreatedFile',
      'CreationFlow',
      'CreationFlowDescriptor',
      'CreationPanelMessage',
      'CreationRequest',
      'CreationService',
      'CreationServiceOptions',
      'CreationSubmission',
      'ExecuteCreationOptions',
      'ExecuteCreationResult',
      'Field',
      'FileField',
      'MAX_EMBEDDED_BYTES',
      'MAX_UPLOAD_BYTES',
      'PlatformResult',
      'PrepareCreationOptions',
      'PrepareCreationResult',
      'SubmissionValidation',
      'TextField',
      'UploadFailedError',
      'choiceValueIn',
      'decodeCreationPanelMessage',
      'defaultNameProblem',
      'describeCreationFlow',
      'embeddedProblem',
      'sourceProblem',
      'targetPaths',
      'validateCreationSubmission',
    ],
    forbiddenSignatureTypes: ['FileSaver', 'ProjectSync', 'WorkspaceSession'],
  },
  lsp: {
    owner: 'LspService',
    entry: 'src/core/lsp/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'DocumentUris',
      'LspApi',
      'LspClientHost',
      'LspClientSession',
      'LspPathMapper',
      'LspService',
      'LspServiceOptions',
      'LspState',
      'LspStatus',
      'LspTarget',
    ],
    forbiddenSignatureTypes: ['LspStreamBridge', 'LspStreamPair', 'Reconnector'],
  },
  mcp: {
    owner: 'McpService',
    entry: 'src/core/mcp/index.ts',
    allowedDependencies: ['platform'],
    publicExports: [
      'CreateMcpServiceOptions',
      'McpCredentialStore',
      'McpDefinition',
      'McpService',
      'McpServiceOptions',
      'McpSettings',
      'McpTarget',
      'createMcpService',
    ],
    forbiddenSignatureTypes: ['CursorMcpConfig', 'McpAccess', 'McpCredentialLock', 'McpRenewalSchedule', 'ProjectTokensApi'],
  },
};

const SHARED_CORE_UTILS = new Set([
  'src/core/asyncUtils.ts',
  'src/core/fsUtils.ts',
]);

function normalizeRel(filePath: string): string {
  return path.relative(ROOT, path.resolve(filePath)).replace(/\\/g, '/');
}

function ownerModuleOf(relPath: string): ModuleName | null {
  if (!relPath.startsWith('src/core/')) {
    return null;
  }
  if (SHARED_CORE_UTILS.has(relPath)) {
    return null;
  }
  const rest = relPath.slice('src/core/'.length);
  if (
    rest.startsWith('platform/') ||
    rest === 'platformHttp.ts' ||
    rest === 'platformTime.ts' ||
    rest === 'projectsApi.ts' ||
    rest === 'sessionService.ts'
  ) {
    return 'platform';
  }
  const slash = rest.indexOf('/');
  if (slash < 0) {
    return null;
  }
  const dir = rest.slice(0, slash);
  if (dir in MODULE_CONTRACT) {
    return dir as ModuleName;
  }
  return null;
}

const CORE_PLATFORM_LEGACY_ALLOWLIST = new Set([
  'src/core/platformHttp.ts',
  'src/core/platformTime.ts',
  'src/core/projectsApi.ts',
  'src/core/sessionService.ts',
  'src/core/platform/jsonDecode.ts',
]);

function isTypeOnlyImport(stmt: ts.Statement): boolean {
  if (ts.isImportDeclaration(stmt) && stmt.importClause) {
    if (stmt.importClause.isTypeOnly) {
      return true;
    }
    if (
      !stmt.importClause.name &&
      stmt.importClause.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings) &&
      stmt.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
  }
  if (ts.isExportDeclaration(stmt) && stmt.isTypeOnly) {
    return true;
  }
  return false;
}

function extractModuleSpecifiers(
  sf: ts.SourceFile,
): Array<{ spec: string; typeOnly: boolean; deferred: boolean }> {
  const specs: Array<{ spec: string; typeOnly: boolean; deferred: boolean }> = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push({ spec: stmt.moduleSpecifier.text, typeOnly: isTypeOnlyImport(stmt), deferred: false });
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push({ spec: stmt.moduleSpecifier.text, typeOnly: isTypeOnlyImport(stmt), deferred: false });
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      specs.push({ spec: stmt.moduleReference.expression.text, typeOnly: false, deferred: false });
    }
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specs.push({ spec: node.arguments[0].text, typeOnly: false, deferred: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function loadTsConfig(): ts.ParsedCommandLine {
  const configPath = path.join(ROOT, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
}

function createProgramWithOverlays(overlays: ReadonlyMap<string, string> = new Map()): {
  program: ts.Program;
  options: ts.CompilerOptions;
  host: ts.CompilerHost;
} {
  const parsed = loadTsConfig();
  const baseHost = ts.createCompilerHost(parsed.options, true);
  const absOverlays = new Map<string, string>();
  for (const [rel, content] of overlays.entries()) {
    absOverlays.set(path.resolve(ROOT, rel), content);
  }

  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      return absOverlays.has(path.resolve(fileName)) || baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      const abs = path.resolve(fileName);
      return absOverlays.get(abs) ?? baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      const abs = path.resolve(fileName);
      const virtual = absOverlays.get(abs);
      if (virtual !== undefined) {
        return ts.createSourceFile(abs, virtual, languageVersion, true);
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };

  const fileNames = Array.from(
    new Set([
      ...parsed.fileNames.filter((f) => normalizeRel(f).startsWith('src/')),
      ...Array.from(absOverlays.keys()),
    ]),
  );
  const program = ts.createProgram(fileNames, parsed.options, host);
  return { program, options: parsed.options, host };
}

function analyzeArchitecture(overlays: ReadonlyMap<string, string> = new Map()): string[] {
  const { program, options, host } = createProgramWithOverlays(overlays);
  const checker = program.getTypeChecker();
  const violations: string[] = [];
  const runtimeEdges = new Map<string, string[]>();
  const moduleEdges = new Map<ModuleName, Set<ModuleName>>();

  const srcFiles = program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && normalizeRel(sf.fileName).startsWith('src/'));

  for (const sf of srcFiles) {
    const fromRel = normalizeRel(sf.fileName);
    const fromMod = ownerModuleOf(fromRel);
    const isCore = fromRel.startsWith('src/core/');
    const deps: string[] = [];
    runtimeEdges.set(fromRel, deps);

    for (const { spec, typeOnly, deferred } of extractModuleSpecifiers(sf)) {
      if (isCore && spec === 'vscode') {
        violations.push(`${fromRel} must not import vscode`);
        continue;
      }

      const resolved = ts.resolveModuleName(spec, sf.fileName, options, host).resolvedModule;
      if (!resolved) {
        continue;
      }
      const toRel = normalizeRel(resolved.resolvedFileName);
      if (!toRel.startsWith('src/')) {
        continue;
      }
      if (!typeOnly && !deferred) {
        deps.push(toRel);
      }

      if (isCore && toRel.startsWith('src/ide/')) {
        violations.push(`${fromRel} must not import IDE module ${toRel}`);
        continue;
      }

      const toMod = ownerModuleOf(toRel);
      if (!toMod) {
        continue;
      }

      if (fromMod === toMod) {
        continue;
      }

      if (fromMod) {
        let modSet = moduleEdges.get(fromMod);
        if (!modSet) {
          modSet = new Set();
          moduleEdges.set(fromMod, modSet);
        }
        modSet.add(toMod);
      }

      const targetContract = MODULE_CONTRACT[toMod];
      const isAllowedContainerException =
        fromRel === 'src/ide/creation/creationCommands.ts' &&
        toRel.startsWith('src/core/creation/container/');
      const isAllowedCorePlatformLegacy =
        isCore && toMod === 'platform' && CORE_PLATFORM_LEGACY_ALLOWLIST.has(toRel);

      if (toRel !== targetContract.entry && !isAllowedContainerException && !isAllowedCorePlatformLegacy) {
        violations.push(`${fromRel} has forbidden deep import into ${toMod}: ${toRel}`);
      }

      if (fromMod && !MODULE_CONTRACT[fromMod].allowedDependencies.includes(toMod)) {
        violations.push(`${fromRel} (${fromMod}) has forbidden dependency on ${toMod} (${toRel})`);
      }
    }
  }

  // Runtime value-import cycle detection across src/ and module-level cycle detection
  const detectCycles = <T extends string>(graph: ReadonlyMap<T, Iterable<T>>, label: string): void => {
    const visitState = new Map<T, 'visiting' | 'visited'>();
    const stack: T[] = [];
    const dfs = (node: T): void => {
      const state = visitState.get(node);
      if (state === 'visited') {
        return;
      }
      if (state === 'visiting') {
        const idx = stack.indexOf(node);
        const cycle = [...stack.slice(idx), node].join(' -> ');
        violations.push(`${label} cycle detected: ${cycle}`);
        return;
      }
      visitState.set(node, 'visiting');
      stack.push(node);
      for (const next of graph.get(node) ?? []) {
        dfs(next);
      }
      stack.pop();
      visitState.set(node, 'visited');
    };
    for (const node of graph.keys()) {
      dfs(node);
    }
  };
  detectCycles(runtimeEdges, 'Dependency');
  detectCycles(moduleEdges, 'Module dependency');

  // Exact public export allowlists, no export *, and no leaked internal types in entry signatures
  for (const [modName, spec] of Object.entries(MODULE_CONTRACT) as Array<[ModuleName, ModuleSpec]>) {
    const absEntry = path.resolve(ROOT, spec.entry);
    const sf = program.getSourceFile(absEntry);
    if (!sf) {
      violations.push(`Missing module entry point: ${spec.entry}`);
      continue;
    }
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.exportClause) {
        violations.push(`${spec.entry} must not use wildcard export *`);
      }
    }
    const sym = checker.getSymbolAtLocation(sf);
    if (!sym) {
      violations.push(`Could not resolve exports of ${spec.entry}`);
      continue;
    }
    const actualExports = checker
      .getExportsOfModule(sym)
      .map((s) => s.getName())
      .sort();
    const expectedExports = [...spec.publicExports].sort();
    if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
      const extra = actualExports.filter((x) => !expectedExports.includes(x));
      const missing = expectedExports.filter((x) => !actualExports.includes(x));
      violations.push(
        `${spec.entry} (${modName}) export mismatch. Extra: [${extra.join(', ')}], Missing: [${missing.join(', ')}]`,
      );
    }

    for (const exp of checker.getExportsOfModule(sym)) {
      const expType = checker.getTypeOfSymbolAtLocation(exp, sf);
      const sigText = checker.typeToString(expType, sf, ts.TypeFormatFlags.NoTruncation);
      for (const forbidden of spec.forbiddenSignatureTypes) {
        const re = new RegExp(`\\b${forbidden}\\b`);
        if (re.test(sigText)) {
          violations.push(`${spec.entry} export "${exp.getName()}" leaks internal type ${forbidden}`);
        }
      }
    }
  }

  return violations;
}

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

describe('Architecture dependency rules (TypeScript compiler API)', () => {
  it('passes all module boundary, dependency direction, cycle, and public export checks on src/', () => {
    expect(analyzeArchitecture()).toEqual([]);
  });

  it('rejects negative fixtures: deep import, reverse dependency, cycle, unexpected export, and leaked internal type', () => {
    // 1. Deep import into another module's internal file
    const deepImport = analyzeArchitecture(
      new Map([['src/ide/badConsumer.ts', `import { FileSaver } from '../core/workspace/fileSaver.js';\nvoid FileSaver;\n`]]),
    );
    expect(deepImport.some((v) => v.includes('forbidden deep import into workspace'))).toBe(true);

    // 2. Forbidden reverse dependency (core/platform importing core/workspace or src/ide)
    const reverseDep = analyzeArchitecture(
      new Map([
        [
          'src/core/platform/badPlatform.ts',
          `import { WorkspaceManager } from '../workspace/index.js';\nimport { composeExtension } from '../../ide/composition.js';\nvoid WorkspaceManager;\nvoid composeExtension;\n`,
        ],
      ]),
    );
    expect(reverseDep.some((v) => v.includes('forbidden dependency on workspace'))).toBe(true);
    expect(reverseDep.some((v) => v.includes('must not import IDE module'))).toBe(true);

    // 3. Dependency cycle
    const cycle = analyzeArchitecture(
      new Map([
        ['src/core/lsp/cycleA.ts', `import { b } from './cycleB.js';\nexport const a = () => b();\n`],
        ['src/core/lsp/cycleB.ts', `import { a } from './cycleA.js';\nexport const b = () => a();\n`],
      ]),
    );
    expect(cycle.some((v) => v.includes('Dependency cycle detected'))).toBe(true);

    // 4. Unexpected export & wildcard re-export in module index
    const badExport = analyzeArchitecture(
      new Map([
        ['src/core/mcp/index.ts', `export * from './mcpAccess.js';\nexport const extraLeak = 1;\n`],
      ]),
    );
    expect(badExport.some((v) => v.includes('must not use wildcard export *'))).toBe(true);
    expect(badExport.some((v) => v.includes('export mismatch'))).toBe(true);

    // 5. Raw implementation type leaked in public signature
    const leakedType = analyzeArchitecture(
      new Map([
        [
          'src/core/workspace/index.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/workspace/index.ts'), 'utf8') +
            `\nimport type { FileSaver } from './fileSaver.js';\nexport function leakSaver(): FileSaver { throw new Error('x'); }\n`,
        ],
      ]),
    );
    expect(leakedType.some((v) => v.includes('leaks internal type FileSaver'))).toBe(true);

    // 6. Literal dynamic import() of vscode or IDE inside core
    const dynamicVscode = analyzeArchitecture(
      new Map([
        [
          'src/core/asyncUtils.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/asyncUtils.ts'), 'utf8') +
            `\nexport function loadEditorForProbe() { return import('vscode'); }\n`,
        ],
      ]),
    );
    expect(dynamicVscode.some((v) => v.includes('src/core/asyncUtils.ts must not import vscode'))).toBe(true);

    const dynamicIde = analyzeArchitecture(
      new Map([
        [
          'src/core/platform/badDynamic.ts',
          `export function loadIde() { return import('../../ide/composition.js'); }\n`,
        ],
      ]),
    );
    expect(dynamicIde.some((v) => v.includes('must not import IDE module'))).toBe(true);

    // 7. Literal dynamic import() of a Node built-in inside core is allowed
    const dynamicNode = analyzeArchitecture(
      new Map([
        [
          'src/core/asyncUtils.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/asyncUtils.ts'), 'utf8') +
            `\nexport function loadFsForProbe() { return import('node:fs'); }\n`,
        ],
      ]),
    );
    expect(dynamicNode).toEqual([]);
  });

  it('enforces Creation Container/Street/Truck separation without arbitrary file-count assertions', () => {
    const containerFiles = walkTsFiles(path.join(SRC_ROOT, 'core', 'creation', 'container'));
    const streetFiles = walkTsFiles(path.join(SRC_ROOT, 'core', 'creation', 'street'));
    const truckFiles = walkTsFiles(path.join(SRC_ROOT, 'ide', 'creation', 'truck'));

    expect(containerFiles.length).toBeGreaterThan(0);
    expect(streetFiles.length).toBeGreaterThan(0);
    expect(truckFiles.length).toBeGreaterThan(0);

    for (const file of containerFiles) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${normalizeRel(file)} must not import node:fs`).not.toMatch(/node:fs/);
      expect(text, `${normalizeRel(file)} must not call fetch`).not.toMatch(/\bfetch\s*\(/);
    }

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
    for (const file of [...streetFiles, ...truckFiles]) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(text, `${normalizeRel(file)} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('keeps package.json manifest contributions matched and broad service locator removed', () => {
    expect(fs.existsSync(path.join(SRC_ROOT, 'ide', 'platformService.ts'))).toBe(false);

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      publisher: string;
      name: string;
      icon: string;
      activationEvents: string[];
      capabilities: {
        virtualWorkspaces: { supported: boolean };
        untrustedWorkspaces: { supported: boolean };
      };
      contributes: {
        commands: Array<{ command: string }>;
        mcpServerDefinitionProviders: Array<{ id: string }>;
      };
    };
    expect(pkg.publisher).toBe('rapiddweller');
    expect(pkg.name).toBe('datamimic');
    expect(fs.existsSync(path.join(ROOT, pkg.icon))).toBe(true);
    expect(pkg.capabilities.virtualWorkspaces.supported).toBe(false);
    expect(pkg.capabilities.untrustedWorkspaces.supported).toBe(false);
    expect(pkg.activationEvents).toEqual(['workspaceContains:.datamimic/workspace.json']);

    const readmeSrc = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    expect(readmeSrc).toContain('virtualWorkspaces');
    expect(readmeSrc).toContain('untrustedWorkspaces');
    expect(readmeSrc).toContain('first local folder');

    const compositionSrc = fs.readFileSync(path.join(SRC_ROOT, 'ide', 'composition.ts'), 'utf8');
    for (const cmd of pkg.contributes.commands) {
      expect(compositionSrc, `Command ${cmd.command} must be registered in composition.ts`).toContain(
        `'${cmd.command}'`,
      );
    }
    const mcpSrc = fs.readFileSync(path.join(SRC_ROOT, 'ide', 'mcpProvider.ts'), 'utf8');
    for (const provider of pkg.contributes.mcpServerDefinitionProviders) {
      expect(mcpSrc).toContain(`'${provider.id}'`);
    }

    const allowedRawPlatform = new Set([
      path.join(SRC_ROOT, 'ide', 'composition.ts'),
      path.join(SRC_ROOT, 'ide', 'platformSessionAdapter.ts'),
    ]);
    for (const file of walkTsFiles(path.join(SRC_ROOT, 'ide'))) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, `${normalizeRel(file)} must not reference DatamimicPlatformService`).not.toMatch(
        /DatamimicPlatformService/,
      );
      if (!allowedRawPlatform.has(file)) {
        expect(text, `${normalizeRel(file)} must not import raw platform APIs`).not.toMatch(
          /\b(PlatformHttp|SessionService|AccountApi|ProjectsApi)\b/,
        );
      }
    }
  });
});
