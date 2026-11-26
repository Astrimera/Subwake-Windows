# CodeY

CodeY is a desktop multi-agent workspace jointly developed by [@deltaYYDS](https://github.com/deltaYYDS) and [@bigfragrance](https://github.com/bigfragrance). Open a local project folder to delegate work and review the results, or start a Quick Chat for a standalone conversation.

The current Windows app uses Electron and runs its own Rust backend. CodeY stores its conversations, tasks, and models in a dedicated database. On Windows, the default data directory is `%LOCALAPPDATA%\CodeY\backend-v1`.

## Build and launch on Windows

Use Windows x64, Git, Node.js 22.12 or later, Rust 1.95 or later with the MSVC toolchain, and Visual Studio C++ Build Tools with the Windows SDK. The repository pins a Node.js version in [`.nvmrc`](.nvmrc). The launcher script uses the .NET Framework 4.x C# compiler.

Open an x64 Developer PowerShell for Visual Studio and run these commands from the repository root.

```powershell
Push-Location .\backend
cargo build --release --locked
Pop-Location

npm --prefix desktop/electron-app ci
npm --prefix desktop/electron-app run build

.\desktop\build-launcher.ps1
.\CodeY.exe
```

In CodeY, open **Settings → Models & API**. Sign in with your ChatGPT subscription, import a local Codex sign-in, or connect a Responses or Chat Completions API provider.

## Working in CodeY

- Use **Your CodeY** to register project folders, delegate subtasks to agents, review approvals, and open task outputs.
- Ask the model in the **Global Hub** to arrange recurring work. Review and confirm the draft in the conversation. Open **Responsibilities** beside the chat to see runs, approvals, and deliveries. Scheduled runs share one project conversation and continue after the desktop exits while the computer is awake.
- Use **Work memory** to edit preferences, project decisions, and temporary instructions and link them to source conversations. Save a completed workflow as a Skill for reuse.
- **Quick Chat** supports standalone and project-linked conversations. Search by title or message text, archive old chats, and export complete conversations.
- **Model preferences** let you rank up to five models for automatic assignment to subtasks. CodeY checks the task's capability requirements before choosing a model.
- Run **Automations** on demand or on a schedule while CodeY is running. Open a run to see its status and result.
- **Import from Other Harnesses** previews selected transcripts from Codex, Claude Code, OpenCode, and Gemini CLI. The same dialog imports skill packages and MCP server configurations.

## Checks for contributors

```powershell
npm --prefix desktop/electron-app run typecheck
npm --prefix desktop/electron-app test

Push-Location .\backend
cargo test --locked
Pop-Location
```

- [Rust backend API, storage, and migrations](backend/HANDOFF.md)
- [Legacy CodeY runtime notes](CODEY.md)
- [Contributing](docs/contributing.md)

## Upstream Codex CLI

CodeY grew out of [OpenAI's Codex CLI](https://github.com/openai/codex). See the [Codex documentation](https://developers.openai.com/codex), [upstream releases](https://github.com/openai/codex/releases/latest), [source build guide](docs/install.md), and [Open source fund](docs/open-source-fund.md).

This repository is licensed under the [Apache-2.0 License](LICENSE).
