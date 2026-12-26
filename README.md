# Subwake

Subwake is a desktop multi-agent workspace jointly developed by [@deltaYYDS](https://github.com/deltaYYDS) and [@bigfragrance](https://github.com/bigfragrance). Open a local project folder to delegate work and review the results, or start a Quick Chat for a standalone conversation.

The current Windows app uses Electron and runs its own Rust backend. Subwake stores its conversations, tasks, and models in a dedicated database. On Windows, the default data directory is `%LOCALAPPDATA%\Subwake\backend-v1`.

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
.\Subwake.exe
```

In Subwake, open **Settings → Models & API**. Choose **Sign in with ChatGPT** and allow ChatGPT plan usage in your browser, or connect your own Responses or Chat Completions API provider.

Subwake uses [OpenAI’s direct sign-in flow for local open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). After upgrading, sign in again for each previous subscription profile. Existing chats, projects, model settings and custom API connections stay on the device. Use the account list to switch profiles. Subwake never switches accounts automatically when a plan reaches its limit.

The selected account determines which models and speed tiers are available. [Manage your plan usage in ChatGPT](https://chatgpt.com/settings/usage), then resume the profile in Subwake. [Preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) apply to subscription requests. Persistent mode on supported Astra models uses Subwake’s local scheduling. Audio and video require a compatible custom API provider.

## Windows update releases

The Windows x64 installer includes [ripgrep 16.0.0](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0) under `backend/tools/ripgrep`. The build verifies the pinned archive and executable, and caches the archive under `out/tool-cache`. For an offline build, pass `-RipgrepArchive` with the official `ripgrep-16.0.0-x86_64-pc-windows-msvc.zip`. Subwake adds its fallback only to child processes. Restricted commands receive a read-only copy of the verified executable.

The Windows installer build checks for updates at startup and in the background. Configure automatic downloads and the release channel under **Settings → General → App updates**.

Provision an Ed25519 publisher key on a separate signing machine and keep the private key outside the repository and the GitHub release workflow. Distribute only its public key to the Windows packager.

```powershell
openssl genpkey -algorithm ED25519 -out C:\keys\publisher-private.pem
openssl pkey -in C:\keys\publisher-private.pem -pubout -out C:\keys\publisher-public.pem
```

Build with a publicly readable release repository and the trusted public key. A build without the key disables automatic updates. Use the same semantic version for the installer and release tag.

```powershell
.\installer\build-installer.ps1 -Version 0.5.0 -UpdateRepository OWNER/REPO `
    -UpdatePublicKeyFile C:\keys\publisher-public.pem -CompanyName "Subwake" `
    -RequireSigning -SigningThumbprint $env:SUBWAKE_SIGNING_THUMBPRINT
```

The [Windows packaging checklist](installer/WINDOWS.md) covers certificate selection, timestamps, isolated tests and clean-machine verification. The build signs the packaged executables with Authenticode and then signs the finished installer. Transfer that exact installer to the Ed25519 signing machine, verify the build, and create its update signature there. Publish both `Subwake-Setup.exe` and `Subwake-Setup.exe.sig` on the matching GitHub release.

```powershell
node installer/sign-update.cjs dist-installer/Subwake-Setup.exe OWNER/REPO v0.5.0 C:\keys\publisher-private.pem
```

Use a tag such as `v0.5.0` for stable releases. For a prerelease, mark it as a prerelease on GitHub and pass `--prerelease` to the signing tool. The beta channel receives both. The installed updater verifies the publisher signature over the repository, version, channel flag, installer size and SHA-256 before making the update available. A verified download remains installable offline. For existing installations that predate publisher verification, distribute the first key-bearing installer through a separately trusted channel.

### Cloudflare R2 mirror

Windows builds configured for `Astrimera/Subwake-Windows` check both GitHub and `https://download.subwake.dev`. The updater selects the newest eligible signed version, prefers R2 for matching releases and retries the same signed installer on GitHub if the mirror download fails. Builds targeting other repositories continue to use GitHub alone.

After signing the final files, stage a new public directory with the publisher **public** key. Use the same version and prerelease flag as the GitHub release.

```powershell
node installer/prepare-r2.cjs dist-installer v0.5.0 C:\keys\publisher-public.pem out\r2-v0.5.0
```

1. Upload `v0.5.0/Subwake-Setup.exe` and its `.sig` to the same paths in `subwake-downloads`. Keep each version immutable.
2. Check the public installer's byte count and SHA-256 against the signed release.
3. Publish `stable.json` at the bucket root last. For a preview, stage with `--prerelease` and publish `beta.json` instead. Keep manifests out of long-lived caches. A release may remain on GitHub alone if the mirror is unavailable.

## Working in Subwake

[中文桌面使用指南](docs/subwake-workflows.zh-CN.md) · [桌面会话接入](backend/DESKTOP_BRIDGE.md)

Use **Ctrl+K** to find a chat, a scheduled plan or a setting. **Ctrl+Shift+K** lists unsent drafts. In a conversation, **Ctrl+F** searches the transcript and **Ctrl+J** toggles the workspace panel.

- Use **Your Subwake** to register project folders, delegate subtasks to agents, review approvals, and open task outputs.
- Ask the **Global Hub** to schedule recurring work. Timed plans start automatically and show the next trigger in the conversation. Ask for a preview to keep a draft. Open **Manage schedules** to pause or edit the plan. Each responsibility has its own conversation. Command approvals and credential access still follow their existing policies.
- To keep schedules running, leave the computer awake and choose **Hide window and keep running** in the system tray. **Quit and stop background tasks** stops the service. When the service restarts, overdue interval checks are combined into a single run. Paused plans stay paused.
- Use **Work memory** to edit preferences, project decisions, and temporary instructions and link them to source conversations. Save a completed workflow as a Skill for reuse.
- **Quick Chat** supports standalone and project-linked conversations. Search by title or message text, archive old chats, and export complete conversations.
- **Model preferences** let you rank up to five models for automatic assignment to subtasks. Subwake checks the task's capability requirements before choosing a model.
- In **Automations**, filter plans by project or status. Pausing a schedule stops future triggers. Open the conversation to stop an active run. Older desktop schedules depend on the desktop app remaining open.
- Open **Execution & recovery** in the workspace panel to review terminals, plans and tracked file changes. Inspect the affected paths before restoring files. Changes made by shell commands and external applications may be outside the checkpoint.
- Use **Save as** on an attachment or **Ctrl+S** in its preview to save the complete attachment. Choose a new filename if the destination already exists.
- **Import from Other Harnesses** previews selected transcripts from Codex, Claude Code, OpenCode, and Gemini CLI. The same dialog imports skill packages and MCP server configurations.

## Checks for contributors

```powershell
npm --prefix desktop/electron-app run typecheck
npm --prefix desktop/electron-app test

Push-Location .\backend
cargo test --locked
Pop-Location
```

On Windows, verify the conversation cards and restart handshake with a local build. The bridge check uses a temporary profile and simulated desktop hosts. Use a fresh output folder for the test launcher.

```powershell
node --test backend/tests/desktop_bridge/card.test.mjs
Push-Location .\backend
cargo build --locked --release
Pop-Location
python backend/tests/desktop_bridge/run.py --backend backend/target/release/subwake-backend.exe
$testBuild = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("subwake-launcher-" + [Guid]::NewGuid().ToString("N")))
& .\desktop\build-launcher.ps1 -OutputRoot $testBuild.FullName
powershell.exe -NoProfile -File .\installer\tests\restart-handoff.ps1 -LauncherPath (Join-Path $testBuild.FullName "Subwake.exe")
```

- [Rust backend API, storage, and migrations](backend/HANDOFF.md)
- [Coordinator context and recovery](backend/COORDINATOR_CONTEXT.md)
- [Contributing](docs/contributing.md)

## Upstream Codex CLI

Subwake grew out of [OpenAI's Codex CLI](https://github.com/openai/codex). See the [Codex documentation](https://developers.openai.com/codex), [upstream releases](https://github.com/openai/codex/releases/latest), [source build guide](docs/install.md), and [Open source fund](docs/open-source-fund.md).

This repository is licensed under the [Apache-2.0 License](LICENSE).
