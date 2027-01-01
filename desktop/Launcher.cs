using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static void Main(string[] arguments)
    {
        if (arguments.Length > 0 && arguments[0] == "--agent-restart")
        {
            Environment.ExitCode = AgentRestart.Run(arguments);
            return;
        }
        try
        {
            LaunchDesktop(arguments.Length == 1 && arguments[0] == "--new-chat");
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Subwake", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    internal static int LaunchDesktop(bool newChat = false)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        // Do not start a replacement backend between desktop shutdown and the
        // update swap. The lock file persists, only the exclusive handle matters.
        try
        {
            using (File.Open(Path.Combine(root, ".subwake-update.lock"),
                FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) { }
        }
        catch (FileNotFoundException) { }
        catch (IOException error)
        {
            if ((error.HResult & 0xffff) == 32) return 0; // ERROR_SHARING_VIOLATION
            throw;
        }
        string installedAppDir = Path.Combine(root, "app");
        string installedElectron = Path.Combine(installedAppDir, "SubwakeApp.exe");
        bool isInstalledLayout = File.Exists(installedElectron);

        string electronAppDir = Path.Combine(root, "desktop", "electron-app");
        string packagedElectron = Path.Combine(electronAppDir, "dist-electron", "Subwake.exe");
        string localElectron = Path.Combine(electronAppDir, "node_modules", "electron", "dist", "electron.exe");
        string electronDistIndex = Path.Combine(electronAppDir, "dist", "index.html");
        bool useLocalElectron = !isInstalledLayout && File.Exists(localElectron) && File.Exists(electronDistIndex);
        bool hasElectronBundle = isInstalledLayout
            || File.Exists(packagedElectron)
            || useLocalElectron;

        // This launcher starts the backend before Electron. Match prepareDevelopmentDesktop
        // even when Explorer inherited an installed profile or a build shell set a data dir.
        if (!isInstalledLayout)
        {
            string devRoot = new DirectoryInfo(root).FullName.TrimEnd(Path.DirectorySeparatorChar) + "-Dev-Data";
            Environment.SetEnvironmentVariable("SUBWAKE_DATA_DIR", Path.Combine(devRoot, "backend-v1"));
            Environment.SetEnvironmentVariable("SUBWAKE_DESKTOP_PROFILE", Path.Combine(devRoot, "profile"));
            Environment.SetEnvironmentVariable("SUBWAKE_HOME", Directory.CreateDirectory(Path.Combine(devRoot, "home")).FullName);
            Environment.SetEnvironmentVariable("CODEX_HOME", Directory.CreateDirectory(Path.Combine(devRoot, "codex")).FullName);
            Environment.SetEnvironmentVariable("CODEX_SQLITE_HOME", null);
            string debug = Path.Combine(root, "backend", "target", "debug", "subwake-backend.exe");
            Environment.SetEnvironmentVariable("SUBWAKE_BACKEND_EXE", File.Exists(debug) ? debug : null);
        }

        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string profile = isInstalledLayout
            ? Path.Combine(localAppData, "Subwake", "profile")
            : Path.Combine(root, "desktop", "profile-electron");
        string logs = isInstalledLayout
            ? Path.Combine(localAppData, "Subwake", "logs")
            : Path.Combine(root, "desktop", "logs");
        string customProfile = Environment.GetEnvironmentVariable("SUBWAKE_DESKTOP_PROFILE");
        if (!String.IsNullOrWhiteSpace(customProfile))
        {
            if (!Path.IsPathRooted(customProfile))
                throw new ArgumentException("SUBWAKE_DESKTOP_PROFILE requires an absolute path.");
            profile = Path.GetFullPath(customProfile);
            logs = Path.Combine(profile, "logs");
        }

        string desktopExe = isInstalledLayout
            ? installedElectron
            : (useLocalElectron ? localElectron : packagedElectron);

        Directory.CreateDirectory(profile);
        Directory.CreateDirectory(logs);

        if (!hasElectronBundle || !File.Exists(desktopExe))
        {
            throw new FileNotFoundException(
                "Required Subwake desktop frontend bundle is missing.",
                File.Exists(desktopExe) ? electronDistIndex : desktopExe);
        }

        SubwakeInstallConfig installCfg = CoordinatorService.ReadInstallConfig(root);
        string v1DataDir = CoordinatorService.ResolveV1DataDir(root);
        string v1BackendExe = CoordinatorService.ResolveV1BackendExe(root);
        if (string.IsNullOrEmpty(v1BackendExe) || !File.Exists(v1BackendExe))
        {
            throw new FileNotFoundException(
                "Required standalone subwake-backend executable is missing.",
                Path.Combine(root, "backend", "subwake-backend.exe"));
        }
        string v1BaseUrl = CoordinatorService.EnsureV1Backend(root, v1DataDir);

        ProcessStartInfo start = new ProcessStartInfo(desktopExe);
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = isInstalledLayout ? installedAppDir : electronAppDir;
        if (useLocalElectron)
        {
            start.Arguments = "\"" + electronAppDir + "\" --user-data-dir=\"" + profile + "\"";
        }
        else
        {
            start.Arguments = "--user-data-dir=\"" + profile + "\"";
        }

        if (newChat) start.Arguments += " --new-chat";
        start.EnvironmentVariables["SUBWAKE_DATA_DIR"] = v1DataDir;
        start.EnvironmentVariables["SUBWAKE_BACKEND_EXE"] = v1BackendExe;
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
                "Backend=" + v1BackendExe,
                "DataDir=" + v1DataDir,
                "BackendUrl=" + v1BaseUrl,
                "Profile=" + profile,
                "PID=" + process.Id
            });
            return process.Id;
        }
    }
}
