using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static void Main(string[] arguments)
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string desktop = Path.Combine(root, "desktop", "app", "CodeY.exe");
            string cli = Path.Combine(root, "codex-rs", "target", "debug", "codex.exe");
            string supervisor = Path.Combine(Path.GetDirectoryName(cli), "codey-runtime.exe");
            string codeModeHost = Path.Combine(Path.GetDirectoryName(cli), "codex-code-mode-host.exe");
            string profile = Path.Combine(root, "desktop", "profile");
            string logs = Path.Combine(root, "desktop", "logs");
            string runtime = Path.Combine(root, "desktop", "runtime");
            string coordinator = Path.Combine(root, "desktop", "coordinator-runtime");
            if (Array.IndexOf(arguments, "--agents") >= 0)
            {
                string connection = File.ReadAllText(Path.Combine(runtime, "connection.json"));
                var serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
                var settings = serializer.Deserialize<System.Collections.Generic.Dictionary<string, object>>(connection);
                Process.Start(new ProcessStartInfo((string)settings["url"]) { UseShellExecute = true });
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
            foreach (string component in new[] { desktop, cli, supervisor, codeModeHost, backend })
            {
                if (!File.Exists(component))
                {
                    throw new FileNotFoundException("Required CodeY component is missing.", component);
                }
            }
            Directory.CreateDirectory(profile);
            Directory.CreateDirectory(logs);
            string coordinatorAddress = CoordinatorService.Ensure(root, coordinator, null);

            ProcessStartInfo start = new ProcessStartInfo(desktop);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WorkingDirectory = root;
            // The Electron main process loads the CodeY home route directly.
            start.Arguments = "--user-data-dir=\"" + profile + "\"";
            start.EnvironmentVariables["CODEX_CLI_PATH"] = backend;
            start.EnvironmentVariables["CODEY_RUNTIME_DIR"] = runtime;
            start.EnvironmentVariables["CODEY_COORDINATOR_DIR"] = coordinator;
            start.EnvironmentVariables["CODEY_AGENT_DIR"] = Path.Combine(root, "desktop", "agents");
            start.EnvironmentVariables["PATH"] = Path.GetDirectoryName(cli) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
            start.EnvironmentVariables["CODEY_MENU_MODULE"] = Path.Combine(root, "desktop", "desktop-menu.js");
            start.EnvironmentVariables["CODEX_ELECTRON_USER_DATA_PATH"] = profile;
            start.EnvironmentVariables["CODEY_LOGIN_MODULE"] = Path.Combine(root, "desktop", "startup-login.js");
            start.EnvironmentVariables["CODEY_ENTRY_MODEL"] = CoordinatorService.StartupModel(coordinatorAddress);

            using (Process process = Process.Start(start))
            {
                File.WriteAllLines(Path.Combine(logs, "launcher.log"), new[]
                {
                    DateTime.UtcNow.ToString("O"),
                    "Desktop=" + desktop,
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
