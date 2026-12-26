using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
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
                if (AnotherDesktopRunning(desktopExe, desktop.Id))
                    return ReportDesktopConflict(progress);

                ProtectData(root, options.DataDir);
                ProtectData(root, Value(config, "data_dir") as string);
                SubwakeStorage.PrepareRoot(Value(config, "data_dir") as string, true);
                stage = Path.Combine(root, ".subwake-update-" + Guid.NewGuid().ToString("N"));
                string incoming = Path.Combine(stage, "incoming");
                string backup = Path.Combine(stage, "previous");
                SubwakeStorage.PrepareRoot(stage, false);
                Directory.CreateDirectory(incoming);
                Directory.CreateDirectory(backup);
                using (Stream zip = InstallEngine.OpenEmbeddedPayload())
                    installedBytes = InstallEngine.ExtractUpdatePayload(zip, incoming, progress);
                VerifyPayload(incoming);
                if (File.Exists(cancel)) return 0;

                // Older launchers can still start a second desktop during extraction.
                // Recheck before letting the requesting desktop stop its backend.
                if (AnotherDesktopRunning(desktopExe, desktop.Id))
                    return ReportDesktopConflict(progress);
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
            updateLock.Dispose();
            updateLock = null;
            if (options.LaunchAfterInstall) InstallEngine.LaunchInstalledApp(root);
            return 0;
        }
        catch (Exception error)
        {
            progress(0, SubwakeI18n.F("UpdFailedLogFmt", error.Message));
            if (desktopStopped)
            {
                if (updateLock != null) { updateLock.Dispose(); updateLock = null; }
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

    private static int ReportDesktopConflict(Action<int, string> progress)
    {
        progress(0, SubwakeI18n.F("UpdFailedLogFmt", SubwakeI18n.T("UpdProcessesBusy")));
        return 32; // ERROR_SHARING_VIOLATION, handled by updateInstall.cjs
    }

    // A tray window has no reliable MainWindowHandle. Count process trees for
    // this exact executable, not Electron's renderer, GPU and utility children.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        internal uint Size, Usage;
        internal int Id;
        internal UIntPtr Heap;
        internal uint Module, Threads;
        internal int ParentId, Priority;
        internal uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Name;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(Microsoft.Win32.SafeHandles.SafeFileHandle handle, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(Microsoft.Win32.SafeHandles.SafeFileHandle handle, ref ProcessEntry entry);

    private static bool AnotherDesktopRunning(string executable, int initiatingPid)
    {
        var parents = new Dictionary<int, int>();
        using (var snapshot = CreateToolhelp32Snapshot(2, 0)) // TH32CS_SNAPPROCESS
        {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            if (snapshot.IsInvalid || !Process32First(snapshot, ref entry))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            do
            {
                if (String.Equals(entry.Name, Path.GetFileName(executable), StringComparison.OrdinalIgnoreCase))
                    parents[entry.Id] = entry.ParentId;
            } while (Process32Next(snapshot, ref entry));
            int error = Marshal.GetLastWin32Error();
            if (error != 18) throw new System.ComponentModel.Win32Exception(error); // ERROR_NO_MORE_FILES
        }
        foreach (int pid in parents.Keys)
        {
            // Ignore only the initiating tree. A same-named parent could belong
            // to a different installation. Bound traversal in case of PID reuse.
            int ancestor = pid;
            for (int i = 0; ancestor != initiatingPid && i < parents.Count; i++)
                if (!parents.TryGetValue(ancestor, out ancestor)) break;
            if (ancestor == initiatingPid) continue;
            try
            {
                using (var other = Process.GetProcessById(pid))
                    if (SamePath(other.MainModule.FileName, executable)) return true;
            }
            catch (ArgumentException) { } // Exited since the snapshot.
            catch (InvalidOperationException) { }
            catch (System.ComponentModel.Win32Exception) { } // Final check still runs before the swap.
        }
        return false;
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

    // A reader of even one freshly extracted file can make Directory.Move
    // report ERROR_ACCESS_DENIED. Retry only the failed rename, including
    // while rolling back, so the component stacks always reflect disk state.
    internal static void Move(string source, string destination, bool? directory = null)
    {
        bool isDirectory = directory ?? Directory.Exists(source);
        var elapsed = Stopwatch.StartNew();
        int delay = 50;
        while (true)
        {
            try
            {
                if (isDirectory) Directory.Move(source, destination);
                else File.Move(source, destination);
                return;
            }
            catch (Exception error)
            {
                if (!(error is IOException || error is UnauthorizedAccessException)) throw;
                int code = error.HResult & 0xffff;
                if (code != 5 && code != 32 && code != 33) throw; // access, sharing, lock
                long remaining = 5000 - elapsed.ElapsedMilliseconds;
                if (remaining <= 0) throw;
                Thread.Sleep((int)Math.Min(remaining, delay));
                delay = Math.Min(delay * 2, 400);

                // Do not follow a redirected path or overwrite a new occupant
                // if the filesystem changed while the installer was waiting.
                SubwakeStorage.CheckPath(source);
                SubwakeStorage.CheckPath(destination);
                if (Directory.Exists(source) != isDirectory ||
                    Directory.Exists(destination) || File.Exists(destination)) throw;
            }
        }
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
