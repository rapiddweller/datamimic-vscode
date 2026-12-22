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
    owner: 'createPlatformRuntime',
    entry: 'src/core/platform/index.ts',
    allowedDependencies: [],
    publicExports: [
      'AsyncMutex',
      'AuthSessionContext',
      'AuthState',
      'CancellationError',
      'CreatePlatformRuntimeOptions',
      'HttpMethod',
      'NATIVE_CALLBACK_AUTHORITY',
      'NATIVE_CALLBACK_PATH',
      'OAuthGrant',
      'PlatformAuthController',
      'PlatformErrorCode',
      'PlatformException',
      'PlatformHttpClient',
      'PlatformHttpResponse',
      'PlatformOrigin',
      'PlatformProject',
      'PlatformProtocolHeader',
      'PlatformProtocolHeaderName',
      'PlatformRequestBody',
      'PlatformRuntime',
      'PlatformSessionFence',
      'PlatformSocketHandle',
      'PlatformTransport',
      'PlatformUser',
      'ProjectRef',
      'SessionExpiredException',
      'SessionStorage',
      'buildNativeOAuthRedirectUri',
      'buildOAuthAuthorizationUrl',
      'createOAuthState',
      'createPkcePair',
      'createPlatformRuntime',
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
      'isAuthContextValid',
      'isProcessAlive',
      'isTransientError',
      'parsePlatformInstant',
      'parseProjectId',
      'projectRefsEqual',
      'registerOAuthClient',
      'safeRmdir',
      'safeUnlink',
      'sleep',
      'writeAtomically',
    ],
    forbiddenSignatureTypes: ['IncomingHttpHeaders', 'SessionService', 'StoredSession', 'PlatformHttp', 'AccountApi', 'ProjectsApi'],
  },
  workspace: {
    owner: 'WorkspaceManager / WorkspaceSession',
    entry: 'src/core/workspace/index.ts',
    allowedDependencies: ['platform'],
    publicExports: [
      'ConnectedWorkspace',
      'CreateWorkspaceManagerOptions',
      'DetectedProjectFolder',
      'DocumentRef',
      'EditorSavePort',
      'FileEvent',
      'FileNotice',
      'FileResolution',
      'FileState',
      'FileTemplate',
      'FlushOptions',
      'FlushResult',
      'FolderIdentity',
      'FolderInUseError',
      'LocalEditor',
      'OwnerRelation',
      'PreparedProjectFolder',
      'StreamState',
      'SyncIssue',
      'SyncedFileRef',
      'UploadFailure',
      'UploadFileType',
      'UploadStatus',
      'WorkspaceCreationPort',
      'WorkspaceFlushPort',
      'WorkspaceManager',
      'WorkspacePathMapper',
      'WorkspacePort',
      'WorkspaceState',
      'WorkspaceSyncPort',
      'WorkspaceUpdate',
      'createWorkspaceCreationPort',
      'createWorkspaceManager',
      'parseProjectPath',
    ],
    forbiddenSignatureTypes: ['FileBases', 'FileSaver', 'LockService', 'ProjectSync', 'WorkspaceEventStream', 'WorkspaceSession', 'ProjectFolder', 'WorkspaceApi', 'LocksApi', 'UploadTaskApi'],
  },
  generation: {
    owner: 'GenerationService / GenerationRunRegistry',
    entry: 'src/core/generation/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'CreateGenerationServiceOptions',
      'EMPTY_COMMENT',
      'GenerationPanelMessage',
      'GenerationService',
      'GenerationSnapshot',
      'GenerationStartOptions',
      'GenerationTask',
      'MAX_COMMENT_LENGTH',
      'OPERATE_FORMATS',
      'ObservedGenerationRun',
      'OperateRequest',
      'RunRef',
      'StartGenerationResult',
      'TASK_TYPES',
      'TaskArtifact',
      'TaskComment',
      'TaskStatus',
      'TaskType',
      'artifactSaveTarget',
      'artifactTarget',
      'createGenerationService',
      'decodeGenerationPanelMessage',
      'decodeOperatePanelMessage',
      'describeSyncIssues',
      'isSucceededStatus',
      'isTerminalStatus',
      'operateCommand',
      'operateFormatOf',
      'renderOperateResponse',
      'runRefKey',
    ],
    forbiddenSignatureTypes: ['GenerationRun', 'GenerationRunRegistry', 'GenerationApi'],
  },
  creation: {
    owner: 'CreationService',
    entry: 'src/core/creation/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'CreateCreationServiceOptions',
      'CreatedFile',
      'CreationFlow',
      'CreationService',
      'CreationSubmission',
      'ExecuteCreationOptions',
      'ExecuteCreationResult',
      'Field',
      'PrepareCreationOptions',
      'PrepareCreationResult',
      'PreparedCreation',
      'UploadFailedError',
      'createCreationService',
      'decodeCreationPanelMessage',
      'describeCreationFlow',
      'sourceProblem',
      'validateCreationSubmission',
    ],
    forbiddenSignatureTypes: ['FileSaver', 'ProjectSync', 'WorkspaceSession'],
  },
  lsp: {
    owner: 'LspService',
    entry: 'src/core/lsp/index.ts',
    allowedDependencies: ['platform', 'workspace'],
    publicExports: [
      'LspClientHost',
      'LspClientSession',
      'LspPathMapper',
      'LspService',
      'LspServiceOptions',
      'LspState',
      'LspStatus',
      'LspTarget',
      'createLspService',
    ],
    forbiddenSignatureTypes: ['LspStreamBridge', 'Reconnector', 'LspApi'],
  },
  mcp: {
    owner: 'McpService',
    entry: 'src/core/mcp/index.ts',
    allowedDependencies: ['platform'],
    publicExports: [
      'McpCredentialStore',
      'McpService',
      'McpSettings',
      'McpTarget',
      'createMcpService',
    ],
    forbiddenSignatureTypes: ['CursorMcpConfig', 'McpCredentialLock', 'McpRenewalSchedule', 'ProjectTokensApi'],
  },
};

function normalizeRel(filePath: string): string {
  return path.relative(ROOT, path.resolve(filePath)).replace(/\\/g, '/');
}

function ownerModuleOf(relPath: string): ModuleName | null {
  if (!relPath.startsWith('src/core/')) {
    return null;
  }
  const rest = relPath.slice('src/core/'.length);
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

const COMPOSITION_ROOT = 'src/ide/composition.ts';

/** True when [sf] can reach createPlatformRuntime: by name, through a namespace, or with import(). */
function usesPlatformRuntimeFactory(sf: ts.SourceFile, options: ts.CompilerOptions, host: ts.CompilerHost): boolean {
  const fromRel = normalizeRel(sf.fileName);
  const isFactorySource = (spec: ts.Expression): boolean => {
    if (!ts.isStringLiteralLike(spec)) {
      return false;
    }
    const resolved = ts.resolveModuleName(spec.text, sf.fileName, options, host).resolvedModule;
    const toRel = resolved ? normalizeRel(resolved.resolvedFileName) : '';
    // The platform entry point is the one permitted re-export of runtime.ts.
    return (
      toRel === 'src/core/platform/index.ts' ||
      (toRel === 'src/core/platform/runtime.ts' && fromRel !== 'src/core/platform/index.ts')
    );
  };
  const isFactory = (el: ts.ImportSpecifier | ts.ExportSpecifier): boolean =>
    (el.propertyName ?? el.name).text === 'createPlatformRuntime';

  const visit = (node: ts.Node): boolean => {
    if (ts.isImportDeclaration(node) && isFactorySource(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      return !!bindings && (ts.isNamespaceImport(bindings) || bindings.elements.some(isFactory));
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && isFactorySource(node.moduleSpecifier)) {
      const clause = node.exportClause;
      return !clause || !ts.isNamedExports(clause) || clause.elements.some(isFactory);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
      return isFactorySource(node.arguments[0]);
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(sf) === true;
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

    if (fromRel !== COMPOSITION_ROOT && usesPlatformRuntimeFactory(sf, options, host)) {
      violations.push(`${fromRel} must not import composition-only capability createPlatformRuntime`);
    }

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

      if (toRel !== targetContract.entry && !isAllowedContainerException) {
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

    for (const stmt of sf.statements) {
      if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) {
        continue;
      }
      for (const el of stmt.exportClause.elements) {
        if (!el.isTypeOnly && /^[A-Z].*(Service|Manager|Api|Registry|Session)$/.test(el.name.text)) {
          violations.push(`${spec.entry} must export "${el.name.text}" as a type and construct it in a factory`);
        }
      }
    }

    for (const exp of checker.getExportsOfModule(sym)) {
      const referencedNames = new Set<string>();
      const visitedTypes = new Set<ts.Type>();
      const visitType = (type: ts.Type): void => {
        if (visitedTypes.has(type)) {
          return;
        }
        visitedTypes.add(type);
        const typeName = type.getSymbol()?.getName();
        if (typeName) {
          referencedNames.add(typeName);
        }
        const aliasName = type.aliasSymbol?.getName();
        if (aliasName) {
          referencedNames.add(aliasName);
        }
        const sigText = checker.typeToString(type, sf, ts.TypeFormatFlags.NoTruncation);
        for (const match of sigText.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
          referencedNames.add(match[0]);
        }
        if (type.isUnionOrIntersection()) {
          for (const member of type.types) {
            visitType(member);
          }
        }
        for (const arg of checker.getTypeArguments(type as ts.TypeReference)) {
          visitType(arg);
        }
        for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
          visitType(sig.getReturnType());
          for (const param of sig.getParameters()) {
            visitType(checker.getTypeOfSymbolAtLocation(param, sf));
          }
        }
        for (const prop of type.getProperties()) {
          const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
          if (!propDecl) {
            continue;
          }
          const mods = ts.getCombinedModifierFlags(propDecl);
          if ((mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 || prop.getName().startsWith('#')) {
            continue;
          }
          const propSource = propDecl.getSourceFile().fileName;
          if (normalizeRel(propSource).startsWith('src/')) {
            visitType(checker.getTypeOfSymbolAtLocation(prop, sf));
          }
        }
      };

      visitType(checker.getTypeOfSymbolAtLocation(exp, sf));
      visitType(checker.getDeclaredTypeOfSymbol(exp));

      for (const forbidden of spec.forbiddenSignatureTypes) {
        if (referencedNames.has(forbidden)) {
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
          'src/core/platform/asyncUtils.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/platform/asyncUtils.ts'), 'utf8') +
            `\nexport function loadEditorForProbe() { return import('vscode'); }\n`,
        ],
      ]),
    );
    expect(dynamicVscode.some((v) => v.includes('src/core/platform/asyncUtils.ts must not import vscode'))).toBe(true);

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
          'src/core/platform/asyncUtils.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/platform/asyncUtils.ts'), 'utf8') +
            `\nexport function loadFsForProbe() { return import('node:fs'); }\n`,
        ],
      ]),
    );
    expect(dynamicNode).toEqual([]);

    // 8. Nested interface member and aliased type leaking internal type
    const nestedLeak = analyzeArchitecture(
      new Map([
        [
          'src/core/workspace/index.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/workspace/index.ts'), 'utf8') +
            `\nimport type { FileSaver } from './fileSaver.js';\nimport type { ProjectSync } from './projectSync.js';\nexport interface LeakedNested { readonly saver: FileSaver; }\nexport type LeakedAlias = { readonly sync: ProjectSync };\n`,
        ],
      ]),
    );
    expect(nestedLeak.some((v) => v.includes('export "LeakedNested" leaks internal type FileSaver'))).toBe(true);
    expect(nestedLeak.some((v) => v.includes('export "LeakedAlias" leaks internal type ProjectSync'))).toBe(true);

    // Core modules and namespace or dynamic imports cannot reach the composition-only factory either
    for (const source of [
      `import { createPlatformRuntime } from '../platform/index.js';\nvoid createPlatformRuntime;\n`,
      `import * as platform from '../platform/index.js';\nvoid platform;\n`,
      `export function load() { return import('../platform/index.js'); }\n`,
    ]) {
      const found = analyzeArchitecture(new Map([['src/core/workspace/badRuntime.ts', source]]));
      expect(found.some((v) => v.includes('composition-only capability createPlatformRuntime'))).toBe(true);
    }

    // An internal type stays visible to the check at any nesting depth
    const deep = 'abcdefghijkl'.split('').reduceRight((inner, key) => `{ ${key}: ${inner} }`, 'FileSaver');
    const deepLeak = analyzeArchitecture(
      new Map([
        [
          'src/core/workspace/index.ts',
          fs.readFileSync(path.join(ROOT, 'src/core/workspace/index.ts'), 'utf8') +
            `\nimport type { FileSaver } from './fileSaver.js';\nexport type DeepLeak = ${deep};\n`,
        ],
      ]),
    );
    expect(deepLeak.some((v) => v.includes('export "DeepLeak" leaks internal type FileSaver'))).toBe(true);

    // 9. Ordinary UI adapter importing composition-only capability or creation container
    const badUiConsumer = analyzeArchitecture(
      new Map([
        [
          'src/ide/badUi.ts',
          `import { createPlatformRuntime } from '../core/platform/index.js';\nimport { createModelFlow } from '../core/creation/container/modelFlows.js';\nvoid createPlatformRuntime;\nvoid createModelFlow;\n`,
        ],
      ]),
    );
    expect(badUiConsumer.some((v) => v.includes('must not import composition-only capability createPlatformRuntime'))).toBe(
      true,
    );
    expect(badUiConsumer.some((v) => v.includes('forbidden deep import into creation'))).toBe(true);
    // Each fixture builds a new TypeScript program.
  }, 90_000);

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
