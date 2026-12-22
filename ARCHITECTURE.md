# Architecture

## Module owners and dependencies

The extension separates plain Node.js core logic (`src/core/**`) from VS Code adapters (`src/ide/**`, `src/extension.ts`).

| Module | Owner | Public entry point | Allowed module dependencies |
| --- | --- | --- | --- |
| `platform` | `createPlatformRuntime` / `PlatformSessionAdapter` | `src/core/platform/index.ts` | None |
| `workspace` | `WorkspaceManager` (`WorkspacePort`) | `src/core/workspace/index.ts` | `platform` |
| `generation` | `GenerationService` | `src/core/generation/index.ts` | `platform`, `workspace` |
| `creation` | `CreationService` | `src/core/creation/index.ts` | `platform`, `workspace` |
| `lsp` | `LspService` | `src/core/lsp/index.ts` | `platform`, `workspace` |
| `mcp` | `McpService` | `src/core/mcp/index.ts` | `platform` |

## Capability boundaries and exceptions

1. `src/ide/composition.ts` is the single composition root that calls `createPlatformRuntime`, wires the six core modules to narrow IDE ports, and registers VS Code disposables once.
2. Core services receive narrow capability ports rather than concrete transport or session classes:
   - `PlatformTransport` provides authenticated HTTP and WebSocket operations without exposing credentials or login/logout controls.
   - `GenerationService` depends on `WorkspaceFlushPort` (`project`, `flush`) rather than the full `WorkspacePort`.
   - `CreationService` depends on `WorkspaceCreationPort` and `WorkspaceSyncPort` (`project`, `projectId`, `paths`, `refreshAndSync`, `isFileSynced`) rather than `WorkspaceApi`, `UploadTaskApi`, or the full `WorkspacePort`.
3. `src/ide/creation/creationCommands.ts` imports `src/core/creation/container/*` directly as the Creation Container/Street/Truck composition root (required by `AGENTS.md` so `street` and `truck` stay flow-agnostic).

## Verification and limitations

Run all checks locally or in CI with:

```sh
npm run check
```

`test/architecture.test.ts` uses the TypeScript compiler API (`ts.createProgram` and `ts.resolveModuleName`) to verify:

- `src/core/**` never imports `vscode` or `src/ide/**` (including dynamic `import()`).
- Cross-module imports resolve only to module `index.ts` entry points (with the documented `creationCommands.ts -> container/*` exception).
- Only `src/ide/composition.ts` calls `createPlatformRuntime`, and feature IDE adapters stay isolated from raw platform APIs.
- Module dependencies follow the directed graph above and contain no cycles.
- Every module `index.ts` matches its exact export allowlist without `export *` and without leaked internal types (checked recursively across nested members, type aliases, call/construct signatures, and generic type arguments).

Limitations that require code review:

- Runtime behavioral invariants (such as shutdown timeouts and concurrent session transitions) are verified by Vitest lifecycle tests rather than static import analysis.
- CI execution on pull requests runs `npm run check` via `.github/workflows/build.yml`; repository branch protection settings remain managed separately by repository owners.
