# DATAMIMIC for Visual Studio Code

Work on DATAMIMIC Platform projects in VS Code: synced project folders, edit locks, the platform's hosted language server, generation runs, and MCP access for IDE agents.

> **Requires a DATAMIMIC Enterprise Platform** and an account on it; this extension does not work without one. Standalone DATAMIMIC CE projects are not supported (see [rapiddweller/datamimic](https://github.com/rapiddweller/datamimic) for CE CLI and local MCP tooling).
>
> Requires Visual Studio Code `1.101.0` or later.

## Supported Workspaces

- **Local trusted folders only**: `virtualWorkspaces` and `untrustedWorkspaces` are disabled (`supported: false` in `package.json`). Project sync, edit locks, hosted LSP, generation runs, and MCP registration run only on local `file://` folders in a trusted VS Code window.
- **Single active project folder**: When multiple workspace folders are open, the extension connects only the first local folder with a valid `.datamimic/workspace.json` identity.
- **Unverified environments**: Multi-root multi-project workspaces, VS Code Remote, browser / VS Code for the Web, and Cursor runtime compatibility are not verified by automated host tests.

## Features

**Platform projects** (**DATAMIMIC** Activity Bar container)

- Sign in with your platform account (`DATAMIMIC: Sign In to Platform`). Only the session ID is stored in VS Code `SecretStorage` (never your password); the session lasts 30 days.
- **Open Project** downloads a project to `~/DATAMIMIC/<platform>/<name>-<id>` (configurable via `datamimic.projectsDirectory`) and opens it as a normal local folder in VS Code. Explorer, Search, Git, and IDE agents work on real files.
- **Three-way sync** keeps the local folder and the platform in step. Local saves and external edits upload; platform changes download without overwriting unsaved editor buffers. Create, rename, move, and delete actions in VS Code reach the platform. A file changed on both sides shows an inline conflict banner (**Keep mine** / **Use platform version**) and an Explorer badge.
- Files deleted outside VS Code are never deleted on the platform automatically: a notification offers **Restore** or **Delete on Platform…**.
- **Server-side edit locks**: viewing a file acquires its edit lease and renews it automatically. When another client holds the lock, an inline banner and status bar indicator show the holder and offer **Take over…** after confirmation.
- **Hosted language server**: completion and diagnostics for synced `.xml` files come directly from the platform's `/lsp/<project-id>` WebSocket using canonical `datamimic://project/<id>/<path>` document URIs. Click the **DATAMIMIC LSP** status bar item to turn the server on or off for the project, check again, or view output logs.
- **File creation and migration wizards** (Explorer context menu and Command Palette):
  - **DATAMIMIC: New File from Template…** creates typed files (`.xml`, `.ent.csv`, `.wgt.csv`, `.scr.py`, `.template.json`, and more) from the platform's live template list.
  - **DATAMIMIC: Generate Model from File…** builds a DATAMIMIC model (and optional template) from any `.json`, `.xml`, or `.csv` file on disk, with automatic CSV delimiter detection and overwrite confirmation.
  - **DATAMIMIC: Migrate File (GWA / AMA)…** migrates GWA `.xlsm` workbooks (`.opctl.csv`) and AMA `.ama` archives with their `.ini` file to models and EDI templates.
- **Generation runs, history, artifacts, comments, and Operate API**:
  - Run generation from the Command Palette (**DATAMIMIC: Generate Data…**), the sidebar toolbar, or native VS Code Tasks (`type: "datamimic"` in `tasks.json`). Every run flushes and syncs local files first and warns about unsynced changes.
  - Each run panel displays live platform status, streaming logs, preview samples (table view for CSV and flat JSON; formatted text for nested JSON and XML), and **Stop** (requests platform cancellation; closing the tab only stops local observation).
  - The **Generation Tasks** sidebar view lists paginated platform task history with inline comment previews. Select any task to reopen logs, previews, and **Artifacts** (including nested paths such as `xml/order.xml`), save individual files safely, open saved text files, or download all artifacts as a ZIP.
  - Edit task comments up to 500 characters (`n/500`, last editor, timestamp) directly in the task view (Platform 4.2.0+).
  - Click **Build Operate curl…** on any XML or JSON artifact to assemble XPath/JSONPath operations for the Artifact Operate API (Platform 4.2.0+), copy a `curl` command reading `$PROJECT_TOKEN` (no secret is ever written), save `request.json`, or click **Run Now** using the IDE session.
- **Project-scoped MCP access for VS Code and Cursor agents**:
  - Registers the active project's `/api/v2/mcp/projects/<id>` server through VS Code's native `McpServerDefinitionProvider` API (`datamimic.platformMcp`) for GitHub Copilot and other VS Code MCP clients, with no token file on disk.
  - When running inside **Cursor** (controlled by `datamimic.mcp.cursorConfig`: `auto`, `enabled`, or `disabled`), also manages a Git-ignored, owner-only (`0600`) `datamimic-platform` entry in `.cursor/mcp.json`, preserves user entries, refuses symlinks or Git-tracked files, never syncs `.cursor/` to the platform, and removes the entry on disconnect or shutdown.
  - Uses a short-lived 24-hour project access token stored in `SecretStorage`, with a dedicated agent client binding and automatic renewal 4 hours before expiry. Toggle with `datamimic.mcp.enabled`.

## Architecture

```mermaid
flowchart TB
  subgraph ide["src/ide: VS Code adapters"]
    EXT["extension.ts: commands, views, tasks"]
    ED["EditingController: watchers, CodeLens banners, decorations"]
    LSP["HostedLanguageServerController: vscode-languageclient"]
    GENUI["GenerationPanel, OperatePanel, GenerationTasksProvider"]
    WIZ["CreationPanel (Truck) & CreationCommands"]
    MCPUI["DatamimicMcpProvider: native McpServerDefinitionProvider"]
  end
  subgraph core["src/core: zero vscode imports, plain Vitest"]
    HTTP["PlatformHttp & SessionService"]
    WS["WorkspaceSession: tree, WebSocket events, locks, FileSaver"]
    SY["ProjectSync & ProjectFolder: three-way sync"]
    GEN["GenerationApi, GenerationRun, OperateRequest, ArtifactTarget"]
    CR["Creation Container & Street flows"]
    BR["LspStreamBridge & DocumentUris"]
    MCP["McpAccess & McpRenewalSchedule"]
  end
  EXT --> ide
  ide --> core
  HTTP --> P[("DATAMIMIC Platform")]
  WS --> P
  SY --> D[("Local project folders")]
  BR --> P
```

`src/core` never imports `vscode`; `test/architecture.test.ts` enforces this rule along with the Container/Street/Truck creation boundaries.

## Development

| Task | Command |
|---|---|
| Install dependencies | `npm install` |
| Typecheck | `npm run typecheck` |
| Run unit and integration tests | `npm run test` |
| Bundle extension (`dist/extension.js`) | `npm run build` |
| Production bundle | `node esbuild.mjs --production` |
| Package `.vsix` | `npm run package` |
| Run all checks | `npm run check` |

Debug locally in VS Code:

1. Open this repository in VS Code.
2. Press `F5` (**Run DATAMIMIC Extension**) to launch an Extension Development Host window.
3. For a local platform, start it with `DM_PLATFORM_PUBLIC_URL=http://localhost:3000`, open the **DATAMIMIC** sidebar, and sign in with `http://localhost:3000`.

Diagnostics appear in the **Output** panel under **DATAMIMIC** and **DATAMIMIC Language Server**.

## Publishing to Visual Studio Marketplace and Open VSX

GitHub Actions (`.github/workflows/build.yml`) runs typechecks, tests, and packages an installable `.vsix` artifact on every pull request, push to `main`, and version tag.

To release to GitHub, Microsoft Visual Studio Marketplace (VS Code), and Open VSX Registry (Cursor, Windsurf, VSCodium):

1. Add a `## [<version>]` section to `CHANGELOG.md` and commit on `main`.
2. Configure repository secrets:
   - `VSCE_PAT`: Azure DevOps Personal Access Token scoped to **Marketplace (Manage)** for publisher `rapiddweller` (Microsoft Visual Studio Marketplace for VS Code).
   - `OVSX_PAT`: Open VSX access token for namespace `rapiddweller` (Open VSX Registry for Cursor and VS Code forks).
3. Push tag `v<version>`. CI verifies the changelog entry, publishes a GitHub Release with the `.vsix`, and automatically publishes to Visual Studio Marketplace (`VSCE_PAT`) and Open VSX (`OVSX_PAT`) when their secrets are set.
