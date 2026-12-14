<!-- Keep a Changelog guide -> https://keepachangelog.com -->

# DATAMIMIC for VS Code Changelog

## [Unreleased]

## [0.1.0]

First release of the DATAMIMIC extension for Visual Studio Code. Requires a DATAMIMIC Enterprise Platform.

- Sign in with your DATAMIMIC Platform account using session authentication stored in VS Code `SecretStorage`, browse projects in the Activity Bar, and open projects as synced local folders under `~/DATAMIMIC/<platform>/<name>-<id>`.
- Three-way folder sync with conflict banners (**Keep mine** / **Use platform version**), Explorer decorations, unsaved-buffer protection, missing-file notifications (**Restore** / **Delete on Platform…**), and safe IDE moves/deletes.
- Real-time workspace event stream and server-side edit locks with automatic acquisition, heartbeats, foreign lock warnings, and confirmed **Take over…**.
- Hosted DATAMIMIC language server integration over `/lsp/<project-id>` with canonical `datamimic://` URI translation, automatic reconnection, and a status bar toggle.
- Generation runs from commands or native VS Code Tasks (`type: "datamimic"`), live status/logs, product previews, paginated **Generation Tasks** history, nested artifact downloads and ZIP export, 500-character task comments, and the Artifact Operate API curl builder with **Run Now**.
- File creation and migration wizards: **New File from Template…**, **Generate Model from File…** (JSON, XML, CSV with delimiter detection), and **Migrate File (GWA / AMA)…**.
- Automatic project-scoped MCP registration for VS Code agents via `McpServerDefinitionProvider` (no token files on disk) and Git-ignored `.cursor/mcp.json` support when running in Cursor (`datamimic.mcp.cursorConfig`), backed by short-lived 24-hour project access tokens stored in `SecretStorage` with automatic renewal.
- GitHub Actions CI workflow publishing `.vsix` artifacts, GitHub Releases, Visual Studio Marketplace (`VSCE_PAT`), and Open VSX Registry (`OVSX_PAT`).
