using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    private static bool IsSafeLoopbackUrl(string raw)
    {
        Uri uri;
        return Uri.TryCreate(raw, UriKind.Absolute, out uri)
            && uri.Scheme == Uri.UriSchemeHttp
            && uri.Host == "127.0.0.1"
            && uri.Port > 0
            && String.IsNullOrEmpty(uri.UserInfo);
    }

    [STAThread]
    private static void Main(string[] arguments)
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            bool legacyRequested = Array.IndexOf(arguments, "--legacy-desktop") >= 0;

            string installedAppDir = Path.Combine(root, "app");
            string installedElectron = Path.Combine(installedAppDir, "SubwakeApp.exe");
            bool isInstalledLayout = File.Exists(installedElectron);

            string legacyDesktop = Path.Combine(root, "desktop", "app", "CodeY.exe");
            string electronAppDir = Path.Combine(root, "desktop", "electron-app");
            string packagedSubwake = Path.Combine(electronAppDir, "dist-electron", "Subwake.exe");
            string packagedElectron = File.Exists(packagedSubwake)
                ? packagedSubwake
                : Path.Combine(electronAppDir, "dist-electron", "CodeY.exe");
            string localElectron = Path.Combine(electronAppDir, "node_modules", "electron", "dist", "electron.exe");
            string electronDistIndex = Path.Combine(electronAppDir, "dist", "index.html");
            bool hasElectronBundle = isInstalledLayout
                || File.Exists(packagedElectron)
                || (File.Exists(localElectron) && File.Exists(electronDistIndex));
            bool useNewElectron = isInstalledLayout || !legacyRequested;

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string cli = Path.Combine(root, "codex-rs", "target", "debug", "codex.exe");
            string supervisor = Path.Combine(Path.GetDirectoryName(cli), "codey-runtime.exe");
            string codeModeHost = Path.Combine(Path.GetDirectoryName(cli), "codex-code-mode-host.exe");
            string profile = isInstalledLayout
                ? Path.Combine(localAppData, "Subwake", "profile")
                : Path.Combine(root, "desktop", useNewElectron ? "profile-electron" : "profile");
            string logs = isInstalledLayout
                ? Path.Combine(localAppData, "Subwake", "logs")
                : Path.Combine(root, "desktop", "logs");
            string runtime = Path.Combine(root, "desktop", "runtime");
            string coordinator = Path.Combine(root, "desktop", "coordinator-runtime");
            if (Array.IndexOf(arguments, "--agents") >= 0)
            {
                string connPath = Path.Combine(runtime, "connection.json");
                if (!File.Exists(connPath)) connPath = Path.Combine(coordinator, "connection.json");
                string connection = File.ReadAllText(connPath);
                var serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
                var settings = serializer.Deserialize<System.Collections.Generic.Dictionary<string, object>>(connection);
                string url = settings != null && settings.ContainsKey("url") ? settings["url"] as string : null;
                if (!IsSafeLoopbackUrl(url))
                {
                    throw new InvalidOperationException("Invalid Subwake runtime address in connection.json.");
                }
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                return;
            }
            string backend = Path.Combine(root, "desktop", "CodeYBackend.exe");

            if (Array.IndexOf(arguments, "--local-account") >= 0)
            {
                Application.EnableVisualStyles();
                while (true)
                {
                    string accountProfile;
                    using (var login = new LocalAccount(supervisor))
                    {
                        if (login.ShowDialog() != DialogResult.OK) return;
                        accountProfile = login.Profile;
                    }
                    if (accountProfile == null) break;
                    string address = CoordinatorService.Ensure(root, Path.Combine(accountProfile, "runtime"),
                        Path.Combine(accountProfile, "codex-home"));
                    using (var workspace = new LocalWorkspace(address, Path.Combine(accountProfile, "workspace")))
                    {
                        if (workspace.ShowDialog() != DialogResult.Retry) return;
                    }
                }
            }
            string desktopExe = isInstalledLayout
                ? installedElectron
                : useNewElectron
                    ? (File.Exists(packagedElectron) ? packagedElectron : localElectron)
                    : legacyDesktop;

            Directory.CreateDirectory(profile);
            Directory.CreateDirectory(logs);

            if (useNewElectron)
            {
                if (!hasElectronBundle || !File.Exists(desktopExe))
                {
                    throw new FileNotFoundException("Required Subwake desktop frontend bundle is missing.", File.Exists(desktopExe) ? electronDistIndex : desktopExe);
                }
                SubwakeInstallConfig installCfg = CoordinatorService.ReadInstallConfig(root);
                string v1DataDir = CoordinatorService.ResolveV1DataDir(root);
                string v1BackendExe = CoordinatorService.ResolveV1BackendExe(root);
                if (string.IsNullOrEmpty(v1BackendExe) || !File.Exists(v1BackendExe))
                {
                    throw new FileNotFoundException("Required standalone codey-backend executable is missing.", Path.Combine(root, "backend", "codey-backend.exe"));
                }
                string v1BaseUrl = CoordinatorService.EnsureV1Backend(root, v1DataDir);

                ProcessStartInfo start = new ProcessStartInfo(desktopExe);
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                start.WorkingDirectory = isInstalledLayout ? installedAppDir : electronAppDir;
                if (!isInstalledLayout && !File.Exists(packagedElectron))
                {
                    start.Arguments = "\"" + electronAppDir + "\" --user-data-dir=\"" + profile + "\"";
                }
                else
                {
                    // Standalone packaged Electron loads resources/app automatically.
                    start.Arguments = "--user-data-dir=\"" + profile + "\"";
                }
                start.EnvironmentVariables["SUBWAKE_DATA_DIR"] = v1DataDir;
                start.EnvironmentVariables["CODEY_DATA_DIR"] = v1DataDir;
                start.EnvironmentVariables["SUBWAKE_BACKEND_EXE"] = v1BackendExe;
                start.EnvironmentVariables["CODEY_BACKEND_EXE"] = v1BackendExe;
                if (installCfg != null && !string.IsNullOrEmpty(installCfg.CoordinatorName)
                    && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("SUBWAKE_COORDINATOR_NAME")))
                {
                    start.EnvironmentVariables["SUBWAKE_COORDINATOR_NAME"] = installCfg.CoordinatorName;
                }
                if (installCfg != null && installCfg.ConfiguredAt > 0
                    && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("SUBWAKE_COORDINATOR_CONFIGURED_AT")))
                {
                    start.EnvironmentVariables["SUBWAKE_COORDINATOR_CONFIGURED_AT"] = installCfg.ConfiguredAt.ToString();
                }

                using (Process process = Process.Start(start))
                {
                    File.WriteAllLines(Path.Combine(logs, "launcher.log"), new[]
                    {
                        DateTime.UtcNow.ToString("O"),
                        "Mode=" + (isInstalledLayout ? "installed-app" : "electron-app"),
                        "Desktop=" + desktopExe,
                        "BackendV1=" + v1BackendExe,
                        "DataDir=" + v1DataDir,
                        "BackendUrl=" + v1BaseUrl,
                        "Profile=" + profile,
                        "PID=" + process.Id
                    });
                }
                return;
            }

            foreach (string component in new[] { desktopExe, cli, supervisor, codeModeHost, backend })
            {
                if (!File.Exists(component))
                {
                    throw new FileNotFoundException("Required Subwake component is missing.", component);
                }
            }
            string coordinatorAddress = CoordinatorService.Ensure(root, coordinator, null);

            ProcessStartInfo legacyStart = new ProcessStartInfo(desktopExe);
            legacyStart.UseShellExecute = false;
            legacyStart.CreateNoWindow = true;
            legacyStart.WorkingDirectory = root;
            legacyStart.Arguments = "--user-data-dir=\"" + profile + "\"";
            legacyStart.EnvironmentVariables["CODEX_CLI_PATH"] = backend;
            legacyStart.EnvironmentVariables["CODEY_RUNTIME_DIR"] = runtime;
            legacyStart.EnvironmentVariables["CODEY_COORDINATOR_DIR"] = coordinator;
            legacyStart.EnvironmentVariables["CODEY_AGENT_DIR"] = Path.Combine(root, "desktop", "agents");
            legacyStart.EnvironmentVariables["PATH"] = Path.GetDirectoryName(cli) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
            legacyStart.EnvironmentVariables["CODEX_ELECTRON_USER_DATA_PATH"] = profile;
            legacyStart.EnvironmentVariables["CODEY_MENU_MODULE"] = Path.Combine(root, "desktop", "desktop-menu.js");
            legacyStart.EnvironmentVariables["CODEY_LOGIN_MODULE"] = Path.Combine(root, "desktop", "startup-login.js");
            legacyStart.EnvironmentVariables["CODEY_ENTRY_MODEL"] = CoordinatorService.StartupModel(coordinatorAddress);

            using (Process process = Process.Start(legacyStart))
            {
                File.WriteAllLines(Path.Combine(logs, "launcher.log"), new[]
                {
                    DateTime.UtcNow.ToString("O"),
                    "Mode=legacy-desktop",
                    "Desktop=" + desktopExe,
                    "CLI=" + cli,
                    "Backend=" + backend,
                    "Profile=" + profile,
                    "PID=" + process.Id
                });
            }
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Subwake", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
