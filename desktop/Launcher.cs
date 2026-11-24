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
            string legacyDesktop = Path.Combine(root, "desktop", "app", "CodeY.exe");
            string electronAppDir = Path.Combine(root, "desktop", "electron-app");
            string packagedElectron = Path.Combine(electronAppDir, "dist-electron", "CodeY.exe");
            string localElectron = Path.Combine(electronAppDir, "node_modules", "electron", "dist", "electron.exe");
            string electronDistIndex = Path.Combine(electronAppDir, "dist", "index.html");
            bool useNewElectron = !legacyRequested && (File.Exists(packagedElectron) || (File.Exists(localElectron) && File.Exists(electronDistIndex)));

            string cli = Path.Combine(root, "codex-rs", "target", "debug", "codex.exe");
            string supervisor = Path.Combine(Path.GetDirectoryName(cli), "codey-runtime.exe");
            string codeModeHost = Path.Combine(Path.GetDirectoryName(cli), "codex-code-mode-host.exe");
            string profile = Path.Combine(root, "desktop", useNewElectron ? "profile-electron" : "profile");
            string logs = Path.Combine(root, "desktop", "logs");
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
                    throw new InvalidOperationException("Invalid CodeY runtime address in connection.json.");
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
            string desktopExe = useNewElectron
                ? (File.Exists(packagedElectron) ? packagedElectron : localElectron)
                : legacyDesktop;
            foreach (string component in new[] { desktopExe, cli, supervisor, codeModeHost, backend })
            {
                if (!File.Exists(component))
                {
                    throw new FileNotFoundException("Required CodeY component is missing.", component);
                }
            }
            Directory.CreateDirectory(profile);
            Directory.CreateDirectory(logs);
            string coordinatorAddress = CoordinatorService.Ensure(root, coordinator, null);

            ProcessStartInfo start = new ProcessStartInfo(desktopExe);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WorkingDirectory = useNewElectron ? electronAppDir : root;
            if (useNewElectron && !File.Exists(packagedElectron))
            {
                start.Arguments = "\"" + electronAppDir + "\" --user-data-dir=\"" + profile + "\"";
            }
            else
            {
                // The Electron main process loads the CodeY home route directly.
                start.Arguments = "--user-data-dir=\"" + profile + "\"";
            }
            start.EnvironmentVariables["CODEX_CLI_PATH"] = backend;
            start.EnvironmentVariables["CODEY_RUNTIME_DIR"] = runtime;
            start.EnvironmentVariables["CODEY_COORDINATOR_DIR"] = coordinator;
            start.EnvironmentVariables["CODEY_AGENT_DIR"] = Path.Combine(root, "desktop", "agents");
            start.EnvironmentVariables["PATH"] = Path.GetDirectoryName(cli) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
            start.EnvironmentVariables["CODEX_ELECTRON_USER_DATA_PATH"] = profile;
            if (!useNewElectron)
            {
                start.EnvironmentVariables["CODEY_MENU_MODULE"] = Path.Combine(root, "desktop", "desktop-menu.js");
                start.EnvironmentVariables["CODEY_LOGIN_MODULE"] = Path.Combine(root, "desktop", "startup-login.js");
                start.EnvironmentVariables["CODEY_ENTRY_MODEL"] = CoordinatorService.StartupModel(coordinatorAddress);
            }

            using (Process process = Process.Start(start))
            {
                File.WriteAllLines(Path.Combine(logs, "launcher.log"), new[]
                {
                    DateTime.UtcNow.ToString("O"),
                    "Mode=" + (useNewElectron ? "electron-app" : "legacy-desktop"),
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
            MessageBox.Show(error.Message, "CodeY", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
