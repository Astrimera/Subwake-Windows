using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using Microsoft.Win32;

internal static class SubwakeUpdate
{
    private const string ConfigFile = "install-config.json";
    private static readonly string[] Components =
    {
        "app", "assets", "backend", "Uninstall-Subwake.exe", "Subwake.exe", ConfigFile
    };

    internal static int Apply(InstallOptions options, Action<int, string> progress)
    {
        bool desktopStopped = false;
        string root = null;
        string stage = null;
        long installedBytes = 0;
        string ready = null;
        string cancel = null;
        FileStream updateLock = null;
        bool preserveBackup = false;
        try
        {
            if (options.UpdateVersion != SubwakeSetupProgram.AppVersion || string.IsNullOrEmpty(options.UpdateReadyPath))
                throw new InvalidOperationException(SubwakeI18n.T("UpdVersionMismatch"));

            root = Path.GetFullPath(options.InstallDir);
            SubwakeStorage.PrepareRoot(root, false);
            ready = Path.GetFullPath(options.UpdateReadyPath);
            cancel = ready + ".cancel";
            string configPath = Path.Combine(root, ConfigFile);
            var serializer = new JavaScriptSerializer();
            var config = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(configPath, Encoding.UTF8));
            string savedLang = Value(config, "language") as string;
            if (!string.IsNullOrWhiteSpace(savedLang))
            {
                SubwakeI18n.SetLanguage(savedLang);
            }
            if (!Equals(Value(config, "app"), SubwakeSetupProgram.AppName) || !File.Exists(Path.Combine(root, "Subwake.exe")))
                throw new InvalidOperationException(SubwakeI18n.T("UpdUnknownInstall"));
            SubwakeStorage.CheckPath(Path.Combine(root, ".subwake-update.lock"));
            updateLock = new FileStream(Path.Combine(root, ".subwake-update.lock"),
                FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            string desktopExe = Path.Combine(root, "app", "SubwakeApp.exe");
            using (Process desktop = Process.GetProcessById(options.UpdateDesktopPid))
            {
                if (!SamePath(desktop.MainModule.FileName, desktopExe))
                    throw new InvalidOperationException(SubwakeI18n.T("UpdProcessMismatch"));

                ProtectData(root, options.DataDir);
                ProtectData(root, Value(config, "data_dir") as string);
                SubwakeStorage.PrepareRoot(Value(config, "data_dir") as string, true);
                stage = Path.Combine(root, ".subwake-update-" + Guid.NewGuid().ToString("N"));
                string incoming = Path.Combine(stage, "incoming");
                string backup = Path.Combine(stage, "previous");
                Directory.CreateDirectory(incoming);
                Directory.CreateDirectory(backup);
                using (Stream zip = InstallEngine.OpenEmbeddedPayload())
                    installedBytes = InstallEngine.ExtractZipSafely(zip, incoming, progress);
                VerifyPayload(incoming);
                if (File.Exists(cancel)) return 0;

                File.WriteAllText(ready, options.UpdateVersion);
                var wait = Stopwatch.StartNew();
                while (!File.Exists(cancel))
                {
                    if (desktop.WaitForExit(200)) break;
                    if (wait.Elapsed > TimeSpan.FromSeconds(45))
                        throw new TimeoutException(SubwakeI18n.T("UpdWaitExitTimeout"));
                }
                if (File.Exists(cancel)) return 0;
                desktopStopped = true;
                WaitForInstalledProcesses(root);

                // Preserve the chosen data path, assistant identity, language and any other
                // install settings. Updating does not recreate shortcuts or startup entries.
                config["version"] = SubwakeSetupProgram.AppVersion;
                File.WriteAllText(Path.Combine(incoming, ConfigFile), serializer.Serialize(config), new UTF8Encoding(false));
                ReplaceComponents(root, incoming, backup, ref preserveBackup);
            }

            UpdateRegistryVersion(root, installedBytes);
            string launcher = Path.Combine(root, "Subwake.exe");
            SubwakeShortcut.UpgradeExisting(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), launcher);
            SubwakeShortcut.UpgradeExisting(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Subwake"), launcher);
            progress(100, SubwakeI18n.T("UpdComplete"));
            if (options.LaunchAfterInstall) InstallEngine.LaunchInstalledApp(root);
            return 0;
        }
        catch (Exception error)
        {
            progress(0, SubwakeI18n.F("UpdFailedLogFmt", error.Message));
            if (desktopStopped)
            {
                if (!preserveBackup && options.LaunchAfterInstall)
                {
                    try { InstallEngine.LaunchInstalledApp(root); } catch { }
                }
                MessageBox.Show(error.Message, SubwakeI18n.T("UpdFailedTitle"), MessageBoxButton.OK, MessageBoxImage.Error);
            }
            return 1;
        }
        finally
        {
            if (updateLock != null) updateLock.Dispose();
            DeleteFile(ready);
            DeleteFile(cancel);
            if (stage != null && !preserveBackup)
            {
                try { Directory.Delete(stage, true); } catch { }
            }
        }
    }

    private static object Value(Dictionary<string, object> values, string key)
    {
        object value;
        return values != null && values.TryGetValue(key, out value) ? value : null;
    }

    private static bool SamePath(string left, string right)
    {
        return string.Equals(Path.GetFullPath(left).TrimEnd('\\'), Path.GetFullPath(right).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    }

    private static bool Inside(string candidate, string directory)
    {
        return Path.GetFullPath(candidate).StartsWith(Path.GetFullPath(directory).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static void ProtectData(string root, string data)
    {
        if (string.IsNullOrWhiteSpace(data)) return;
        foreach (string name in new[] { "app", "assets", "backend" })
        {
            string component = Path.Combine(root, name);
            if (SamePath(data, component) || Inside(data, component))
                throw new InvalidOperationException(SubwakeI18n.T("UpdDataInsideApp"));
        }
    }

    private static void VerifyPayload(string incoming)
    {
        foreach (string file in new[] { "app\\SubwakeApp.exe", "app\\resources\\app\\dist\\index.html",
            "app\\resources\\app\\electron\\main.cjs", "backend\\subwake-backend.exe", "Subwake.exe", "Uninstall-Subwake.exe" })
        {
            if (!File.Exists(Path.Combine(incoming, file)))
                throw new InvalidDataException(SubwakeI18n.F("UpdMissingComponentFmt", file));
        }
        if (!Directory.Exists(Path.Combine(incoming, "assets")))
            throw new InvalidDataException(SubwakeI18n.T("UpdMissingAssets"));
    }

    private static void WaitForInstalledProcesses(string root)
    {
        var wait = Stopwatch.StartNew();
        while (wait.Elapsed < TimeSpan.FromSeconds(10))
        {
            bool running = false;
            foreach (string name in new[] { "SubwakeApp", "Subwake", "subwake-backend" })
            {
                foreach (Process process in Process.GetProcessesByName(name))
                {
                    using (process)
                    {
                        try { running |= Inside(process.MainModule.FileName, root); }
                        catch (InvalidOperationException) { }
                        catch (System.ComponentModel.Win32Exception) { }
                    }
                }
            }
            if (!running) return;
            Thread.Sleep(200);
        }
        throw new TimeoutException(SubwakeI18n.T("UpdProcessesBusy"));
    }

    private static void ReplaceComponents(string root, string incoming, string backup, ref bool preserveBackup)
    {
        var saved = new Stack<string>();
        var installed = new Stack<string>();
        try
        {
            foreach (string name in Components)
            {
                string destination = Path.Combine(root, name);
                if (Directory.Exists(destination) || File.Exists(destination))
                {
                    if ((File.GetAttributes(destination) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException(SubwakeI18n.F("UpdSymlinkComponentFmt", name));
                    Move(destination, Path.Combine(backup, name));
                    saved.Push(name);
                }
                Move(Path.Combine(incoming, name), destination);
                installed.Push(name);
            }
        }
        catch (Exception error)
        {
            try
            {
                while (installed.Count > 0)
                {
                    string name = installed.Pop();
                    Move(Path.Combine(root, name), Path.Combine(incoming, name));
                }
                while (saved.Count > 0)
                {
                    string name = saved.Pop();
                    Move(Path.Combine(backup, name), Path.Combine(root, name));
                }
            }
            catch (Exception)
            {
                preserveBackup = true;
                throw new IOException(SubwakeI18n.F("UpdRollbackFailedFmt", backup), error);
            }
            throw;
        }
    }

    private static void Move(string source, string destination)
    {
        if (Directory.Exists(source)) Directory.Move(source, destination);
        else File.Move(source, destination);
    }

    private static void UpdateRegistryVersion(string root, long installedBytes)
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(SubwakeSetupProgram.UninstallRegKey, true))
            {
                string location = key == null ? null : key.GetValue("InstallLocation") as string;
                if (!string.IsNullOrWhiteSpace(location) && SamePath(location, root))
                {
                    key.SetValue("DisplayVersion", SubwakeSetupProgram.AppVersion, RegistryValueKind.String);
                    key.SetValue("Publisher", SubwakeSetupProgram.Publisher, RegistryValueKind.String);
                    key.SetValue("EstimatedSize", (int)Math.Max(1024, installedBytes / 1024), RegistryValueKind.DWord);
                }
            }
        }
        catch { }
    }

    private static void DeleteFile(string path)
    {
        if (path != null) try { File.Delete(path); } catch { }
    }
}
