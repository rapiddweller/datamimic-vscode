# Working on this repository

## Architecture rules

1. `src/core/**` must never import `vscode` or `src/ide/**`. Every core module runs in plain Node.js and is tested with Vitest against `test/fakePlatform.ts`.
2. Creation wizards follow the Container, Street, and Truck separation (`test/architecture.test.ts` enforces these rules):
   - Only `src/ide/creation/creationCommands.ts` imports `src/core/creation/container/*`.
   - `src/core/creation/street/**` and `src/ide/creation/truck/**` must never name a flow or file extension literal.
   - `src/core/creation/container/**` must perform no filesystem or network I/O.
3. Never write session cookies, passwords, or project access tokens into synced project files, logs, generated `curl` commands, or the clipboard. Managed local-only agent configs (such as `.cursor/mcp.json`) must stay excluded from platform sync, be Git-ignored before first write, refuse symlinks and Git-tracked files, use owner-only permissions (`0600`), and clean up on disconnect.

## Writing standard: ASD-STE100

Keep English documentation, changelogs, commit messages, and code comments concise and direct:

1. Write one idea per sentence in active voice and present tense.
2. Use "must" for requirements and "can" for possibilities.
3. Keep command, flag, and file names exact in code font.
4. Split verification into "Verified locally" and "Not verified". Never imply a test ran when it did not.
