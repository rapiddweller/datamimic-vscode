# Architecture

## Module owners and dependencies

The extension separates plain Node.js core logic (`src/core/**`) from VS Code adapters (`src/ide/**`, `src/extension.ts`).

| Module | Owner | Public entry point | Allowed module dependencies |
| --- | --- | --- | --- |
| `platform` | `SessionService` / `PlatformSessionAdapter` | `src/core/platform/index.ts` | None |
| `workspace` | `WorkspaceManager` / `WorkspaceSession` | `src/core/workspace/index.ts` | `platform` |
| `generation` | `GenerationService` / `GenerationRunRegistry` | `src/core/generation/index.ts` | `platform`, `workspace` |
| `creation` | `CreationService` | `src/core/creation/index.ts` | `platform`, `workspace` |
| `lsp` | `LspService` | `src/core/lsp/index.ts` | `platform`, `workspace` |
| `mcp` | `McpService` | `src/core/mcp/index.ts` | `platform` |

## Documented exceptions

1. `src/ide/composition.ts` is the single composition root that wires the six core modules to narrow IDE ports and registers VS Code disposables once.
2. `src/ide/creation/creationCommands.ts` imports `src/core/creation/container/*` directly as the Creation Container/Street/Truck composition root.
3. `src/core/platform/identity.ts` exports `PlatformTransportPort` and `createFeatureTransport` for composition and feature adapters.

## Verification and limitations

Run all checks locally or in CI with:

```sh
npm run check
```

`test/architecture.test.ts` uses the TypeScript compiler API (`ts.createProgram` and `ts.resolveModuleName`) to verify:

- `src/core/**` never imports `vscode` or `src/ide/**`.
- Cross-module imports resolve only to module `index.ts` entry points (with the documented `creationCommands.ts -> container/*` exception).
- Module dependencies follow the directed graph above and contain no cycles.
- Every module `index.ts` matches its exact export allowlist without `export *` or leaked internal types in top-level export signatures.

Limitations that require code review:

- Indirect type leakage nested inside unreferenced or deeply aliased method bodies is not flagged by top-level signature string matching.
- CI execution on pull requests runs `npm run check` via `.github/workflows/build.yml`; repository branch protection settings remain managed separately by repository owners.
