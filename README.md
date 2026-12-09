# Subwake for macOS

Subwake is a desktop multi-agent workspace jointly developed by [@deltaYYDS](https://github.com/deltaYYDS) and [@bigfragrance](https://github.com/bigfragrance). Open a local project folder to delegate work and review the results, or start a Quick Chat for a standalone conversation.

This repository tracks the macOS edition alongside the [Windows source repository](https://github.com/Astrimera/CodeY). The initial macOS snapshot combines Windows commit `c909a27` with the pending changes in the active Windows checkout. Both editions share the Electron desktop, Rust backend, and SQLite data model.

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

In Subwake, open **Settings → Models & API**. Sign in with your ChatGPT subscription, import a local Codex sign-in, or connect a Responses or Chat Completions API provider.

## Build and launch on macOS

Install Git, Xcode Command Line Tools, the Node.js version in `.nvmrc`, and Rust 1.95 or later. Use native Node.js and Rust toolchains for your Mac's architecture. Build an app and disk image from the repository root.

```sh
npm --prefix desktop/electron-app ci
npm --prefix desktop/electron-app run package:mac
```

The script prints the paths to `Subwake.app` and a disk image under `dist-macos/`. For local testing, open the app built on your Mac. For a ready-to-distribute build, follow the signing instructions below. The installed Mac app offers **Open at Login** in the **Subwake** menu.

On a new Mac installation, the backend stores its files under `~/Library/Application Support/Subwake/backend-v1` and uses the macOS Keychain to protect saved secrets. `SUBWAKE_DATA_DIR` can point the desktop and backend to a different data directory. Existing macOS source installations under the earlier XDG location are detected automatically. When moving data from Windows, re-enter API keys and sign in again so the new Mac can encrypt the credentials with its own Keychain.

### Signing and publishing macOS releases

The private source repository can store signed disk images for authenticated downloads. The optional in-app update checker uses a separate, publicly readable release feed.

Use a Developer ID Application identity available in the signing Mac's Keychain and a previously configured `notarytool` Keychain profile. Set `SUBWAKE_MAC_SIGN_IDENTITY` to the identity's full name and `SUBWAKE_MAC_NOTARY_PROFILE` to the profile name. For in-app update checks, also set `SUBWAKE_UPDATE_REPOSITORY` to the public GitHub release repository and `SUBWAKE_UPDATE_PUBLIC_KEY_FILE` to the Ed25519 public key file. Run `npm --prefix desktop/electron-app run package:mac -- 0.5.0` with the release version.

For each architecture, sign the final disk image on the release signing machine with `node installer/sign-update.cjs PATH_TO_DMG OWNER/REPO v0.5.0 PATH_TO_PRIVATE_KEY`. Publish `Subwake-macos-arm64.dmg` or `Subwake-macos-x64.dmg` and its matching `.sig` on that GitHub release. The Mac app checks for and verifies downloads, then quits and opens the disk image when the user chooses to install it. The user applies the update by replacing the app in Finder.

Computer Use Ultra, the bundled native QQ login runtime, and agent-initiated desktop/backend replacement are currently Windows features. A Mac can be configured with a compatible external OneBot service.

## Windows update releases

The Windows installer build checks for updates at startup and in the background. Configure automatic downloads and the release channel under **Settings → General → App updates**.

Provision an Ed25519 publisher key on a separate signing machine and keep the private key outside the repository and the GitHub release workflow. Distribute only its public key to the Windows packager.

```powershell
openssl genpkey -algorithm ED25519 -out C:\keys\publisher-private.pem
openssl pkey -in C:\keys\publisher-private.pem -pubout -out C:\keys\publisher-public.pem
```

Build with a publicly readable release repository and the trusted public key. A build without the key disables automatic updates. Use the same semantic version for the installer and release tag.

```powershell
.\installer\build-installer.ps1 -Version 0.5.0 -UpdateRepository OWNER/REPO -UpdatePublicKeyFile C:\keys\publisher-public.pem
```

Transfer the completed installer to the signing machine, verify the build, and sign it there. Publish both `Subwake-Setup.exe` and `Subwake-Setup.exe.sig` on the matching GitHub release.

```powershell
node installer/sign-update.cjs dist-installer/Subwake-Setup.exe OWNER/REPO v0.5.0 C:\keys\publisher-private.pem
```

Use a tag such as `v0.5.0` for stable releases. For a prerelease, mark it as a prerelease on GitHub and pass `--prerelease` to the signing tool. The beta channel receives both. The installed updater verifies the publisher signature over the repository, version, channel flag, installer size and SHA-256 before making the update available. A verified download remains installable offline. For existing installations that predate publisher verification, distribute the first key-bearing installer through a separately trusted channel.

## Working in Subwake

- Use **Your Subwake** to register project folders, delegate subtasks to agents, review approvals, and open task outputs.
- Ask the model in the **Global Hub** to arrange recurring work. Review and confirm the draft in the conversation. Open **Responsibilities** beside the chat to see runs, approvals, and deliveries. Scheduled runs share one project conversation and continue after the desktop exits while the computer is awake.
- Use **Work memory** to edit preferences, project decisions, and temporary instructions and link them to source conversations. Save a completed workflow as a Skill for reuse.
- **Quick Chat** supports standalone and project-linked conversations. Search by title or message text, archive old chats, and export complete conversations.
- **Model preferences** let you rank up to five models for automatic assignment to subtasks. Subwake checks the task's capability requirements before choosing a model.
- Run **Automations** on demand or on a schedule while Subwake is running. Open a run to see its status and result.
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
- [Legacy Subwake runtime notes](SUBWAKE.md)
- [Contributing](docs/contributing.md)

## Upstream Codex CLI

Subwake grew out of [OpenAI's Codex CLI](https://github.com/openai/codex). See the [Codex documentation](https://developers.openai.com/codex), [upstream releases](https://github.com/openai/codex/releases/latest), [source build guide](docs/install.md), and [Open source fund](docs/open-source-fund.md).

This repository is licensed under the [Apache-2.0 License](LICENSE).
