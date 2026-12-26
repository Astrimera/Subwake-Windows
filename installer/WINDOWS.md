# Windows packaging and verification

Run the build from the repository root on Windows x64. The version defaults to the backend Cargo version. The company defaults to Subwake. Use `-CompanyName` to supply the actual publisher for the Details page and Windows Settings. The verified publisher shown by Windows comes from the signing certificate.

## Optional ChatGPT session routing

Interactive setup asks whether to use Codex-style conversation identifiers with ChatGPT plan requests. Fresh installs and upgrades without a saved choice default to off. Silent installs can only keep an existing choice for the same installation and data directory. Run setup again and clear the checkbox to turn it off.

This option sends an opaque, conversation-specific identifier to OpenAI to help match the same prefix after reconnecting. Cache hits depend on the service. Signing in still uses Subwake's own registration. No Codex credentials, app-server or changes to custom API connections are involved.

## Signing a release

Use the [release command in the README](../README.md#windows-update-releases) on a machine with the Windows SDK and access to a code signing certificate. Select the certificate by thumbprint in CurrentUser\\My. Use `-MachineCertificate` for LocalMachine\\My, `-SignToolPath` for an explicit Windows SDK SignTool path, and `-TimestampUrl` to select an RFC 3161 endpoint. Keep private keys out of the checkout.

- Local builds without signing options are unsigned. The `-RequireSigning` switch rejects a missing certificate, including an empty environment variable.
- The build stages the branded Electron binary, launcher, Rust backend and uninstaller. Each is signed and verified before compression. The setup embeds the ZIP as the CLR resource `Subwake.Payload.zip`. The final signing pass covers the complete installer.
- The build uses SHA-256 for file and timestamp digests. It checks the signature, timestamp and selected certificate before publishing the output. See [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool).
- Generate the detached update signature only after all Authenticode work is complete. Any subsequent change to the installer requires a new update signature. Newly signed binaries can still show a [SmartScreen reputation warning](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

## Automated checks

Run these in Windows PowerShell. The identity test extracts the embedded payload and uses temporary shell folders and an isolated registry subtree. It also checks legacy shortcut repair and removes the test payload using the packaged uninstaller's manifest.

```powershell
$setup = (Resolve-Path .\dist-installer\Subwake-Setup.exe).Path
powershell.exe -NoProfile -STA -File .\installer\tests\windows-identity.ps1 -SetupPath $setup
powershell.exe -NoProfile -STA -File .\installer\tests\bundled-tools.ps1 -SetupPath $setup
powershell.exe -NoProfile -STA -File .\installer\tests\upgrade-defaults.ps1 -SetupPath $setup
powershell.exe -NoProfile -STA -File .\installer\tests\update-instances.ps1 -SetupPath $setup
powershell.exe -NoProfile -STA -File .\installer\tests\update-locks.ps1 -SetupPath $setup
pwsh.exe -NoProfile -File .\installer\tests\signed-payload.ps1 -SetupPath $setup
npm --prefix desktop/electron-app test
```

The signed-payload test needs PowerShell 7.2 or newer. It signs a temporary copy with a disposable, untrusted certificate and checks extraction. Real publisher and timestamp verification happens during the signed build.

## Clean Windows profile

Use a fresh test profile for the interactive checks. Record the installer hash, Windows version, scaling and pass or fail for each item.

- [ ] Install with both shortcuts enabled and launch disabled. Check both names and icons before opening Subwake.
- [ ] Launch from Start, pin to the taskbar, quit from the tray, and reopen from the pin. Check for one icon and a working desktop. Try **New chat** from the Jump List with the app closed and running.
- [ ] Check the process name and icon in Task Manager and the volume mixer. Check the tray in both system themes with the app theme set independently. Inspect 125%, 150% and 200% scaling.
- [ ] Check Details and Digital Signatures for the launcher, app, setup and uninstaller. Verify the backend signature and timestamps.
- [ ] Minimize, hide to tray and repeat-launch from both shortcuts. Check that the existing window restores and receives focus. Verify taskbar download progress clears on completion and cancellation.
- [ ] Trigger a local Subwake notification and verify the displayed app name, icon and activation of the existing window.
- [ ] Check the name, version, publisher, size and icon in Installed apps. Uninstall, confirm owned shortcuts and binaries disappear, and confirm retained user data and unrelated files survive.
