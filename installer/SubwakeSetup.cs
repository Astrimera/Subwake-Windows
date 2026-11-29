using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using Microsoft.Win32;
using WinForms = System.Windows.Forms;

internal sealed class InstallOptions
{
    public string CoordinatorName;
    public string InstallDir;
    public string DataDir;
    public bool CreateDesktopShortcut;
    public bool CreateStartMenuShortcut;
    public bool LaunchAtStartup;
    public bool LaunchAfterInstall;
    public bool Silent;
    public string ExternalPayloadPath;
    public string LogFilePath;
    public string PreviewSnapshotDir;
}

internal static class SubwakeSetupProgram
{
    internal const string AppName = "Subwake";
    internal const string AppVersion = "0.4.0";
    internal const string PayloadMagic = "SUBWAKEP";
    internal const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Subwake";
    internal const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    internal static string ExecutablePath
    {
        get { return Assembly.GetExecutingAssembly().Location; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        InstallOptions cli;
        string parseError;
        if (!TryParseArgs(args, out cli, out parseError))
        {
            WriteError(cli, parseError);
            if (cli == null || !cli.Silent)
            {
                MessageBox.Show(parseError, "Subwake 安装程序", MessageBoxButton.OK, MessageBoxImage.Error);
            }
            return 2;
        }

        if (cli.Silent)
        {
            string cleanedName;
            string nameErr;
            if (!ValidateCoordinatorName(cli.CoordinatorName, out cleanedName, out nameErr))
            {
                string msg = "静默安装必须通过 --coordinator-name 指定有效的总控自定义名称：" + nameErr;
                WriteError(cli, msg);
                return 2;
            }
            cli.CoordinatorName = cleanedName;
            try
            {
                InstallEngine.Execute(cli, delegate(int pct, string msg)
                {
                    AppendLog(cli.LogFilePath, string.Format("[{0,3}%] {1}", pct, msg));
                });
                if (cli.LaunchAfterInstall)
                {
                    InstallEngine.LaunchInstalledApp(cli.InstallDir);
                }
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(cli, "安装失败: " + ex.Message);
                return 1;
            }
        }

        var app = new Application();
        app.ShutdownMode = ShutdownMode.OnMainWindowClose;
        var wizard = new SetupWizardWindow(cli);

        if (!string.IsNullOrEmpty(cli.PreviewSnapshotDir))
        {
            wizard.RunPreviewSnapshotExport(cli.PreviewSnapshotDir);
            return 0;
        }

        app.MainWindow = wizard.Window;
        app.Run(wizard.Window);
        return wizard.InstallSucceeded ? 0 : 1;
    }

    internal static string DefaultInstallDir()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return System.IO.Path.Combine(local, "Programs", "Subwake");
    }

    internal static string DefaultDataDir(out bool detectedLegacyData)
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string modern = System.IO.Path.Combine(local, "Subwake", "backend-v1");
        string legacy = System.IO.Path.Combine(local, "CodeY", "backend-v1");
        if (!Directory.Exists(modern) && Directory.Exists(legacy))
        {
            detectedLegacyData = true;
            return legacy;
        }
        detectedLegacyData = false;
        return modern;
    }

    internal static int CountCodePoints(string text)
    {
        if (string.IsNullOrEmpty(text)) return 0;
        int count = 0;
        for (int i = 0; i < text.Length; i++)
        {
            count++;
            if (char.IsHighSurrogate(text[i]) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
            {
                i++;
            }
        }
        return count;
    }

    internal static bool ValidateCoordinatorName(string raw, out string cleaned, out string error)
    {
        cleaned = raw == null ? "" : raw.Trim();
        if (cleaned.Length == 0)
        {
            error = "请输入总控自定义名称（必填）";
            return false;
        }
        if (CountCodePoints(cleaned) > 32)
        {
            error = "总控名称不能超过 32 个字符";
            return false;
        }
        for (int i = 0; i < cleaned.Length; i++)
        {
            char c = cleaned[i];
            if (c < 32 || c == 127 || char.IsControl(c))
            {
                error = "总控名称不能包含换行符或控制字符";
                return false;
            }
        }
        error = "";
        return true;
    }

    internal static long CurrentUnixMilliseconds()
    {
        DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        return (long)(DateTime.UtcNow - epoch).TotalMilliseconds;
    }

    private static bool TryParseArgs(string[] args, out InstallOptions opts, out string error)
    {
        bool unusedLegacy;
        opts = new InstallOptions
        {
            CoordinatorName = "",
            InstallDir = DefaultInstallDir(),
            DataDir = DefaultDataDir(out unusedLegacy),
            CreateDesktopShortcut = true,
            CreateStartMenuShortcut = true,
            LaunchAtStartup = false,
            LaunchAfterInstall = true,
            Silent = false,
            ExternalPayloadPath = null,
            LogFilePath = null,
            PreviewSnapshotDir = null
        };
        error = "";
        if (args == null) return true;

        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i] ?? "";
            string lower = a.ToLowerInvariant();
            if (lower == "--silent" || lower == "/s" || lower == "-s")
            {
                opts.Silent = true;
            }
            else if (lower == "--no-shortcuts")
            {
                opts.CreateDesktopShortcut = false;
                opts.CreateStartMenuShortcut = false;
            }
            else if (lower == "--no-desktop-shortcut")
            {
                opts.CreateDesktopShortcut = false;
            }
            else if (lower == "--no-startmenu-shortcut")
            {
                opts.CreateStartMenuShortcut = false;
            }
            else if (lower == "--no-launch")
            {
                opts.LaunchAfterInstall = false;
            }
            else if (lower == "--autostart")
            {
                opts.LaunchAtStartup = true;
            }
            else if (lower == "--coordinator-name" || lower == "--name")
            {
                if (i + 1 >= args.Length) { error = "缺少 --coordinator-name 参数值"; return false; }
                opts.CoordinatorName = args[++i];
            }
            else if (lower.StartsWith("--coordinator-name="))
            {
                opts.CoordinatorName = a.Substring("--coordinator-name=".Length);
            }
            else if (lower == "--install-dir" || lower == "--dir")
            {
                if (i + 1 >= args.Length) { error = "缺少 --install-dir 参数值"; return false; }
                opts.InstallDir = args[++i];
            }
            else if (lower.StartsWith("--install-dir="))
            {
                opts.InstallDir = a.Substring("--install-dir=".Length);
            }
            else if (lower == "--data-dir")
            {
                if (i + 1 >= args.Length) { error = "缺少 --data-dir 参数值"; return false; }
                opts.DataDir = args[++i];
            }
            else if (lower.StartsWith("--data-dir="))
            {
                opts.DataDir = a.Substring("--data-dir=".Length);
            }
            else if (lower == "--payload")
            {
                if (i + 1 >= args.Length) { error = "缺少 --payload 参数值"; return false; }
                opts.ExternalPayloadPath = args[++i];
            }
            else if (lower == "--log")
            {
                if (i + 1 >= args.Length) { error = "缺少 --log 参数值"; return false; }
                opts.LogFilePath = args[++i];
            }
            else if (lower == "--preview-snapshots")
            {
                if (i + 1 >= args.Length) { error = "缺少 --preview-snapshots 参数值"; return false; }
                opts.PreviewSnapshotDir = args[++i];
            }
            else
            {
                error = "未知参数: " + a;
                return false;
            }
        }
        return true;
    }

    private static void WriteError(InstallOptions opts, string message)
    {
        try { Console.Error.WriteLine(message); } catch { }
        if (opts != null && !string.IsNullOrEmpty(opts.LogFilePath))
        {
            AppendLog(opts.LogFilePath, "ERROR: " + message);
        }
    }

    private static void AppendLog(string logPath, string line)
    {
        if (string.IsNullOrEmpty(logPath)) return;
        try
        {
            string dir = System.IO.Path.GetDirectoryName(logPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.AppendAllText(logPath, line + Environment.NewLine, new UTF8Encoding(false));
        }
        catch { }
    }
}

internal static class InstallEngine
{
    internal static void Execute(InstallOptions opts, Action<int, string> progress)
    {
        if (progress == null) progress = delegate { };

        string cleanedName;
        string nameErr;
        if (!SubwakeSetupProgram.ValidateCoordinatorName(opts.CoordinatorName, out cleanedName, out nameErr))
        {
            throw new InvalidOperationException(nameErr);
        }
        opts.CoordinatorName = cleanedName;

        if (string.IsNullOrWhiteSpace(opts.InstallDir))
        {
            throw new InvalidOperationException("安装目录不能为空。");
        }
        if (string.IsNullOrWhiteSpace(opts.DataDir))
        {
            throw new InvalidOperationException("数据目录不能为空。");
        }

        string installDir = System.IO.Path.GetFullPath(opts.InstallDir.Trim());
        string dataDir = System.IO.Path.GetFullPath(opts.DataDir.Trim());
        opts.InstallDir = installDir;
        opts.DataDir = dataDir;

        progress(3, "校验总控名称「" + cleanedName + "」与目标路径");
        StopProcessesInInstallDir(installDir, dataDir, progress);

        Directory.CreateDirectory(installDir);
        Directory.CreateDirectory(dataDir);

        string tempZipPath = null;
        bool deleteTempZip = false;
        try
        {
            if (!string.IsNullOrEmpty(opts.ExternalPayloadPath) && File.Exists(opts.ExternalPayloadPath))
            {
                tempZipPath = opts.ExternalPayloadPath;
                progress(12, "读取外部安装包载荷");
            }
            else
            {
                progress(6, "解析内嵌安装载荷");
                tempZipPath = ExtractEmbeddedPayloadToTemp(SubwakeSetupProgram.ExecutablePath, progress);
                deleteTempZip = true;
            }

            long totalExtractedBytes = ExtractZipSafely(tempZipPath, installDir, progress);

            progress(90, "写入总控身份配置与本地目录映射");
            long configuredAt = SubwakeSetupProgram.CurrentUnixMilliseconds();
            WriteInstallAndCoordinatorConfigs(installDir, dataDir, cleanedName, configuredAt);
            TrySyncRunningBackendProfile(dataDir, cleanedName);

            progress(95, "配置桌面快捷方式与系统卸载项");
            CreateShortcuts(opts, installDir, cleanedName);
            ApplyStartupPreference(opts, installDir);
            RegisterWindowsUninstaller(installDir, cleanedName, totalExtractedBytes);

            progress(100, "安装完成，全局总控已命名为「" + cleanedName + "」");
        }
        finally
        {
            if (deleteTempZip && !string.IsNullOrEmpty(tempZipPath))
            {
                try { if (File.Exists(tempZipPath)) File.Delete(tempZipPath); } catch { }
            }
        }
    }

    private static string ExtractEmbeddedPayloadToTemp(string exePath, Action<int, string> progress)
    {
        using (FileStream fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < 16)
            {
                throw new InvalidDataException("安装包文件不完整（缺少载荷尾标）。");
            }
            fs.Seek(-16, SeekOrigin.End);
            byte[] trailer = new byte[16];
            ReadExact(fs, trailer, 0, 16);
            string magic = Encoding.ASCII.GetString(trailer, 8, 8);
            if (magic != SubwakeSetupProgram.PayloadMagic)
            {
                throw new InvalidDataException("安装包载荷校验失败（未找到有效的 SUBWAKEP 打包数据）。请通过 build-installer.ps1 重新构建。");
            }
            long payloadLength = BitConverter.ToInt64(trailer, 0);
            if (payloadLength <= 0 || payloadLength > fs.Length - 16)
            {
                throw new InvalidDataException("安装包载荷长度异常，文件可能已损坏。");
            }

            long payloadStart = fs.Length - 16 - payloadLength;
            fs.Seek(payloadStart, SeekOrigin.Begin);

            string tempZip = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "subwake-setup-" + Guid.NewGuid().ToString("N") + ".zip");
            using (FileStream outStream = new FileStream(tempZip, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                byte[] buffer = new byte[1024 * 1024];
                long remaining = payloadLength;
                long copied = 0;
                while (remaining > 0)
                {
                    int toRead = (int)Math.Min(buffer.Length, remaining);
                    int n = fs.Read(buffer, 0, toRead);
                    if (n <= 0) throw new EndOfStreamException("读取内嵌载荷时提前到达文件末尾。");
                    outStream.Write(buffer, 0, n);
                    remaining -= n;
                    copied += n;
                    int pct = 6 + (int)((copied * 12) / Math.Max(1, payloadLength));
                    progress(Math.Min(18, pct), "准备运行环境安装包...");
                }
            }
            return tempZip;
        }
    }

    private static void ReadExact(Stream stream, byte[] buffer, int offset, int count)
    {
        int total = 0;
        while (total < count)
        {
            int n = stream.Read(buffer, offset + total, count - total);
            if (n <= 0) throw new EndOfStreamException("无法读取完整的安装包尾标。");
            total += n;
        }
    }

    private static long ExtractZipSafely(string zipPath, string installDir, Action<int, string> progress)
    {
        string normalizedRoot = System.IO.Path.GetFullPath(installDir);
        if (!normalizedRoot.EndsWith(System.IO.Path.DirectorySeparatorChar.ToString()))
        {
            normalizedRoot += System.IO.Path.DirectorySeparatorChar;
        }

        long totalBytes = 0;
        using (ZipArchive archive = ZipFile.OpenRead(zipPath))
        {
            int totalEntries = Math.Max(1, archive.Entries.Count);
            int index = 0;
            foreach (ZipArchiveEntry entry in archive.Entries)
            {
                index++;
                string relative = entry.FullName.Replace('/', System.IO.Path.DirectorySeparatorChar);
                while (relative.StartsWith(System.IO.Path.DirectorySeparatorChar.ToString()))
                {
                    relative = relative.Substring(1);
                }
                if (relative.Length == 0) continue;

                string destPath = System.IO.Path.GetFullPath(System.IO.Path.Combine(normalizedRoot, relative));
                if (!destPath.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("检测到非法压缩包路径: " + entry.FullName);
                }

                if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\") || string.IsNullOrEmpty(entry.Name))
                {
                    Directory.CreateDirectory(destPath);
                }
                else
                {
                    string parent = System.IO.Path.GetDirectoryName(destPath);
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    using (Stream src = entry.Open())
                    using (FileStream dst = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        src.CopyTo(dst);
                    }
                    totalBytes += entry.Length;
                }

                if (index == totalEntries || index % 6 == 0)
                {
                    int pct = 18 + (int)((index * 70L) / totalEntries);
                    progress(Math.Min(88, pct), "释放文件: " + entry.FullName);
                }
            }
        }
        return totalBytes;
    }

    private static void WriteInstallAndCoordinatorConfigs(
        string installDir,
        string dataDir,
        string coordinatorName,
        long configuredAt)
    {
        var serializer = new JavaScriptSerializer();
        var utf8NoBom = new UTF8Encoding(false);

        var installConfig = new Dictionary<string, object>
        {
            { "app", SubwakeSetupProgram.AppName },
            { "version", SubwakeSetupProgram.AppVersion },
            { "coordinator_name", coordinatorName },
            { "name", coordinatorName },
            { "configured_at", configuredAt },
            { "install_dir", installDir },
            { "data_dir", dataDir }
        };
        File.WriteAllText(
            System.IO.Path.Combine(installDir, "install-config.json"),
            serializer.Serialize(installConfig),
            utf8NoBom);

        var coordinatorProfile = new Dictionary<string, object>
        {
            { "name", coordinatorName },
            { "coordinator_name", coordinatorName },
            { "configured_at", configuredAt },
            { "source", "installer" }
        };
        File.WriteAllText(
            System.IO.Path.Combine(dataDir, "coordinator-profile.json"),
            serializer.Serialize(coordinatorProfile),
            utf8NoBom);
    }

    private static void TrySyncRunningBackendProfile(string dataDir, string coordinatorName)
    {
        try
        {
            string connPath = System.IO.Path.Combine(dataDir, "connection-v1.json");
            if (!File.Exists(connPath)) return;
            var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(connPath, Encoding.UTF8));
            if (map == null) return;
            string baseUrl = map.ContainsKey("base_url") ? map["base_url"] as string : null;
            string token = map.ContainsKey("token") ? map["token"] as string : null;
            if (string.IsNullOrEmpty(baseUrl) || string.IsNullOrEmpty(token)) return;
            Uri parsed;
            if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out parsed)
                || parsed.Scheme != Uri.UriSchemeHttp
                || parsed.Host != "127.0.0.1")
            {
                return;
            }

            string payload = new JavaScriptSerializer().Serialize(new Dictionary<string, object>
            {
                { "name", coordinatorName }
            });
            byte[] bytes = new UTF8Encoding(false).GetBytes(payload);
            var req = (HttpWebRequest)WebRequest.Create(baseUrl.TrimEnd('/') + "/coordinator-profile");
            req.Method = "PUT";
            req.Proxy = null;
            req.Timeout = 2000;
            req.ContentType = "application/json; charset=utf-8";
            req.Headers["Authorization"] = "Bearer " + token;
            req.ContentLength = bytes.Length;
            using (Stream s = req.GetRequestStream())
            {
                s.Write(bytes, 0, bytes.Length);
            }
            using (var resp = (HttpWebResponse)req.GetResponse()) { }
        }
        catch { }
    }

    private static void StopProcessesInInstallDir(string installDir, string dataDir, Action<int, string> progress)
    {
        string normalized = System.IO.Path.GetFullPath(installDir);
        if (!normalized.EndsWith(System.IO.Path.DirectorySeparatorChar.ToString()))
        {
            normalized += System.IO.Path.DirectorySeparatorChar;
        }
        if (!Directory.Exists(normalized)) return;

        try
        {
            string connPath = System.IO.Path.Combine(dataDir, "connection-v1.json");
            if (File.Exists(connPath))
            {
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                    File.ReadAllText(connPath, Encoding.UTF8));
                if (map != null && map.ContainsKey("pid"))
                {
                    int pid = Convert.ToInt32(map["pid"]);
                    string baseUrl = map.ContainsKey("base_url") ? map["base_url"] as string : null;
                    string token = map.ContainsKey("token") ? map["token"] as string : null;
                    if (pid > 0 && IsProcessInsideDir(pid, normalized) && !string.IsNullOrEmpty(baseUrl) && !string.IsNullOrEmpty(token))
                    {
                        progress(4, "优雅关闭当前运行中的 Subwake 后台");
                        var req = (HttpWebRequest)WebRequest.Create(baseUrl.TrimEnd('/') + "/admin/shutdown");
                        req.Method = "POST";
                        req.Proxy = null;
                        req.Timeout = 2000;
                        req.ContentLength = 0;
                        req.Headers["Authorization"] = "Bearer " + token;
                        using (var resp = (HttpWebResponse)req.GetResponse()) { }
                        Thread.Sleep(500);
                    }
                }
            }
        }
        catch { }

        int myPid = Process.GetCurrentProcess().Id;
        foreach (string procName in new[] { "SubwakeApp", "Subwake", "codey-backend" })
        {
            try
            {
                Process[] list = Process.GetProcessesByName(procName);
                foreach (Process p in list)
                {
                    using (p)
                    {
                        if (p.Id == myPid) continue;
                        if (IsProcessInsideDir(p.Id, normalized))
                        {
                            try { p.Kill(); p.WaitForExit(3000); } catch { }
                        }
                    }
                }
            }
            catch { }
        }
    }

    private static bool IsProcessInsideDir(int pid, string normalizedDirWithSlash)
    {
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                string exe = p.MainModule != null ? p.MainModule.FileName : null;
                if (string.IsNullOrEmpty(exe)) return false;
                return System.IO.Path.GetFullPath(exe).StartsWith(normalizedDirWithSlash, StringComparison.OrdinalIgnoreCase);
            }
        }
        catch
        {
            return false;
        }
    }

    private static void CreateShortcuts(InstallOptions opts, string installDir, string coordinatorName)
    {
        string launcherExe = System.IO.Path.Combine(installDir, "Subwake.exe");
        string uninstallerExe = System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe");
        string desc = "Subwake · 总控：" + coordinatorName;

        if (opts.CreateDesktopShortcut)
        {
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            CreateShortcutFile(
                System.IO.Path.Combine(desktop, "Subwake.lnk"),
                launcherExe,
                installDir,
                launcherExe + ",0",
                desc);
        }

        if (opts.CreateStartMenuShortcut)
        {
            string startMenu = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string folder = System.IO.Path.Combine(startMenu, "Subwake");
            Directory.CreateDirectory(folder);
            CreateShortcutFile(
                System.IO.Path.Combine(folder, "Subwake.lnk"),
                launcherExe,
                installDir,
                launcherExe + ",0",
                desc);
            if (File.Exists(uninstallerExe))
            {
                CreateShortcutFile(
                    System.IO.Path.Combine(folder, "卸载 Subwake.lnk"),
                    uninstallerExe,
                    installDir,
                    uninstallerExe + ",0",
                    "卸载 Subwake");
            }
        }
    }

    private static void CreateShortcutFile(
        string shortcutPath,
        string targetPath,
        string workingDirectory,
        string iconLocation,
        string description)
    {
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) return;
        object shellObj = Activator.CreateInstance(shellType);
        try
        {
            object shortcut = shellType.InvokeMember(
                "CreateShortcut",
                BindingFlags.InvokeMethod,
                null,
                shellObj,
                new object[] { shortcutPath });
            Type scType = shortcut.GetType();
            scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
            scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDirectory });
            scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconLocation });
            scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description });
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            Marshal.FinalReleaseComObject(shortcut);
        }
        finally
        {
            Marshal.FinalReleaseComObject(shellObj);
        }
    }

    private static void ApplyStartupPreference(InstallOptions opts, string installDir)
    {
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(SubwakeSetupProgram.RunRegKey))
        {
            if (key == null) return;
            if (opts.LaunchAtStartup)
            {
                key.SetValue("Subwake", "\"" + System.IO.Path.Combine(installDir, "Subwake.exe") + "\"", RegistryValueKind.String);
            }
            else if (key.GetValue("Subwake") != null)
            {
                key.DeleteValue("Subwake", false);
            }
        }
    }

    private static void RegisterWindowsUninstaller(string installDir, string coordinatorName, long extractedBytes)
    {
        string launcherExe = System.IO.Path.Combine(installDir, "Subwake.exe");
        string uninstallerExe = System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe");
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(SubwakeSetupProgram.UninstallRegKey))
        {
            if (key == null) return;
            key.SetValue("DisplayName", SubwakeSetupProgram.AppName, RegistryValueKind.String);
            key.SetValue("DisplayVersion", SubwakeSetupProgram.AppVersion, RegistryValueKind.String);
            key.SetValue("Publisher", "Subwake", RegistryValueKind.String);
            key.SetValue("InstallLocation", installDir, RegistryValueKind.String);
            key.SetValue("DisplayIcon", launcherExe + ",0", RegistryValueKind.String);
            key.SetValue("UninstallString", "\"" + uninstallerExe + "\"", RegistryValueKind.String);
            key.SetValue("QuietUninstallString", "\"" + uninstallerExe + "\" --silent", RegistryValueKind.String);
            key.SetValue("EstimatedSize", (int)Math.Max(1024, extractedBytes / 1024), RegistryValueKind.DWord);
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            key.SetValue("Comments", "总控自定义名称：" + coordinatorName, RegistryValueKind.String);
        }
    }

    internal static void LaunchInstalledApp(string installDir)
    {
        string launcherExe = System.IO.Path.Combine(installDir, "Subwake.exe");
        if (!File.Exists(launcherExe)) return;
        Process.Start(new ProcessStartInfo(launcherExe)
        {
            WorkingDirectory = installDir,
            UseShellExecute = true
        });
    }
}

internal sealed class SetupWizardWindow
{
    private const string SubwakeMarkPathData =
        "M457.48 523.56C456.81 522.68 454.79 520.11 453.46 518.3C452.14 516.49 450.84 514.62 449.56 512.69C448.28 510.76 447.02 508.78 445.79 506.73C444.55 504.69 443.34 502.59 442.16 500.43C440.98 498.28 439.82 496.06 438.7 493.8C437.58 491.54 436.49 489.22 435.43 486.85C434.38 484.48 433.36 482.06 432.38 479.6C431.39 477.13 430.45 474.61 429.55 472.05C428.64 469.49 427.78 466.88 426.96 464.23C426.15 461.57 425.37 458.87 424.64 456.13C423.92 453.39 423.24 450.6 422.61 447.78C421.98 444.95 421.4 442.08 420.87 439.17C420.35 436.27 419.87 433.32 419.45 430.33C419.04 427.34 418.67 424.32 418.37 421.26C418.07 418.2 417.83 415.1 417.65 411.96C417.47 408.83 417.35 405.66 417.3 402.45C417.25 399.25 417.26 396.01 417.35 392.74C417.43 389.47 417.58 386.16 417.81 382.83C418.04 379.49 418.34 376.12 418.72 372.73C419.1 369.34 419.55 365.91 420.09 362.46C420.63 359.01 421.25 355.53 421.96 352.02C422.66 348.52 423.45 344.99 424.34 341.44C425.22 337.89 426.19 334.32 427.26 330.73C428.32 327.14 429.48 323.53 430.75 319.91C432.01 316.29 433.36 312.65 434.83 309C436.29 305.36 437.86 301.7 439.54 298.04C441.21 294.38 442.99 290.71 444.89 287.04C446.78 283.38 448.79 279.71 450.91 276.05C453.03 272.4 455.27 268.74 457.63 265.1C459.99 261.47 462.46 257.84 465.06 254.24C467.66 250.64 470.38 247.06 473.22 243.51C476.07 239.97 479.04 236.44 482.13 232.96C485.23 229.49 488.45 226.04 491.8 222.65C495.15 219.26 498.63 215.91 502.23 212.62C505.84 209.34 509.57 206.11 513.43 202.95C517.29 199.79 521.28 196.7 525.39 193.69C529.51 190.68 533.75 187.74 538.11 184.91C542.48 182.07 546.97 179.32 551.58 176.67C556.18 174.03 560.92 171.48 565.76 169.05C570.6 166.63 575.57 164.3 580.64 162.12C585.71 159.93 590.9 157.86 596.18 155.94C601.46 154.02 606.86 152.22 612.34 150.59C617.82 148.95 623.41 147.45 629.07 146.13C634.74 144.8 643.45 143.22 646.32 142.64A29.28 29.28 0 0 0 650.36 85.9C646.95 84.91 636.81 81.75 629.9 79.95C623 78.14 615.99 76.52 608.91 75.09C601.84 73.66 594.67 72.41 587.46 71.37C580.24 70.32 572.95 69.47 565.61 68.82C558.28 68.18 550.88 67.73 543.46 67.49C536.03 67.25 528.55 67.21 521.07 67.38C513.58 67.56 506.05 67.94 498.53 68.54C491 69.13 483.45 69.94 475.92 70.96C468.38 71.99 460.84 73.22 453.32 74.67C445.81 76.12 438.3 77.79 430.83 79.67C423.36 81.55 415.91 83.65 408.52 85.95C401.13 88.26 393.77 90.79 386.48 93.52C379.19 96.25 371.95 99.2 364.79 102.35C357.63 105.5 350.54 108.87 343.54 112.43C336.54 116 329.62 119.77 322.81 123.74C316 127.71 309.27 131.89 302.68 136.25C296.08 140.61 289.58 145.18 283.22 149.92C276.87 154.66 270.62 159.6 264.53 164.71C258.43 169.82 252.46 175.12 246.66 180.58C240.85 186.05 235.18 191.69 229.68 197.49C224.19 203.28 218.84 209.25 213.67 215.36C208.51 221.48 203.51 227.75 198.7 234.16C193.88 240.57 189.24 247.13 184.8 253.81C180.36 260.49 176.11 267.32 172.06 274.25C168.01 281.18 164.15 288.25 160.5 295.41C156.86 302.57 153.41 309.86 150.19 317.22C146.96 324.59 143.95 332.06 141.16 339.6C138.37 347.15 135.79 354.79 133.44 362.49C131.1 370.18 128.97 377.96 127.08 385.78C125.19 393.61 123.53 401.5 122.1 409.42C120.68 417.34 119.48 425.32 118.52 433.31C117.57 441.3 116.85 449.34 116.37 457.37C115.89 465.41 115.64 473.47 115.64 481.52C115.64 489.57 115.88 497.64 116.36 505.68C116.84 513.71 117.56 521.75 118.52 529.75C119.49 537.74 120.69 545.72 122.13 553.65C123.58 561.58 125.26 569.47 127.18 577.3C129.11 585.13 131.27 592.91 133.67 600.61C136.06 608.31 138.7 615.95 141.56 623.49C144.43 631.04 147.53 638.51 150.86 645.87C154.19 653.22 157.75 660.5 161.53 667.64C165.31 674.79 169.33 681.84 173.55 688.74C177.78 695.64 182.23 702.44 186.89 709.07C191.54 715.7 199.05 725.29 201.49 728.53A163.97 163.97 0 1 0 457.48 523.56Z M566.52 500.44C567.19 501.32 569.21 503.89 570.54 505.7C571.86 507.51 573.16 509.38 574.44 511.31C575.72 513.24 576.98 515.22 578.21 517.27C579.45 519.31 580.66 521.41 581.84 523.57C583.02 525.72 584.18 527.94 585.3 530.2C586.42 532.46 587.51 534.78 588.57 537.15C589.62 539.52 590.64 541.94 591.62 544.4C592.61 546.87 593.55 549.39 594.45 551.95C595.36 554.51 596.22 557.12 597.04 559.77C597.85 562.43 598.63 565.13 599.36 567.87C600.08 570.61 600.76 573.4 601.39 576.22C602.02 579.05 602.6 581.92 603.13 584.83C603.65 587.73 604.13 590.68 604.55 593.67C604.96 596.66 605.33 599.68 605.63 602.74C605.93 605.8 606.17 608.9 606.35 612.04C606.53 615.17 606.65 618.34 606.7 621.55C606.75 624.75 606.74 627.99 606.65 631.26C606.57 634.53 606.42 637.84 606.19 641.17C605.96 644.51 605.66 647.88 605.28 651.27C604.9 654.66 604.45 658.09 603.91 661.54C603.37 664.99 602.75 668.47 602.04 671.98C601.34 675.48 600.55 679.01 599.66 682.56C598.78 686.11 597.81 689.68 596.74 693.27C595.68 696.86 594.52 700.47 593.25 704.09C591.99 707.71 590.64 711.35 589.17 715C587.71 718.64 586.14 722.3 584.46 725.96C582.79 729.62 581.01 733.29 579.11 736.96C577.22 740.62 575.21 744.29 573.09 747.95C570.97 751.6 568.73 755.26 566.37 758.9C564.01 762.53 561.54 766.16 558.94 769.76C556.34 773.36 553.62 776.94 550.78 780.49C547.93 784.03 544.96 787.56 541.87 791.04C538.77 794.51 535.55 797.96 532.2 801.35C528.85 804.74 525.37 808.09 521.77 811.38C518.16 814.66 514.43 817.89 510.57 821.05C506.71 824.21 502.72 827.3 498.61 830.31C494.49 833.32 490.25 836.26 485.89 839.09C481.52 841.93 477.03 844.68 472.42 847.33C467.82 849.97 463.08 852.52 458.24 854.95C453.4 857.37 448.43 859.7 443.36 861.88C438.29 864.07 433.1 866.14 427.82 868.06C422.54 869.98 417.14 871.78 411.66 873.41C406.18 875.05 400.59 876.55 394.93 877.87C389.26 879.2 380.55 880.78 377.68 881.36A29.28 29.28 0 0 0 373.64 938.1C377.05 939.09 387.19 942.25 394.1 944.05C401 945.86 408.01 947.48 415.09 948.91C422.16 950.34 429.33 951.59 436.54 952.63C443.76 953.68 451.05 954.53 458.39 955.18C465.72 955.82 473.12 956.27 480.54 956.51C487.97 956.75 495.45 956.79 502.93 956.62C510.42 956.44 517.95 956.06 525.47 955.46C533 954.87 540.55 954.06 548.08 953.04C555.62 952.01 563.16 950.78 570.68 949.33C578.19 947.88 585.7 946.21 593.17 944.33C600.64 942.45 608.09 940.35 615.48 938.05C622.87 935.74 630.23 933.21 637.52 930.48C644.81 927.75 652.05 924.8 659.21 921.65C666.37 918.5 673.46 915.13 680.46 911.57C687.46 908 694.38 904.23 701.19 900.26C708 896.29 714.73 892.11 721.32 887.75C727.92 883.39 734.42 878.82 740.78 874.08C747.13 869.34 753.38 864.4 759.47 859.29C765.57 854.18 771.54 848.88 777.34 843.42C783.15 837.95 788.82 832.31 794.32 826.51C799.81 820.72 805.16 814.75 810.33 808.64C815.49 802.52 820.49 796.25 825.3 789.84C830.12 783.43 834.76 776.87 839.2 770.19C843.64 763.51 847.89 756.68 851.94 749.75C855.99 742.82 859.85 735.75 863.5 728.59C867.14 721.43 870.59 714.14 873.81 706.78C877.04 699.41 880.05 691.94 882.84 684.4C885.63 676.85 888.21 669.21 890.56 661.51C892.9 653.82 895.03 646.04 896.92 638.22C898.81 630.39 900.47 622.5 901.9 614.58C903.32 606.66 904.52 598.68 905.48 590.69C906.43 582.7 907.15 574.66 907.63 566.63C908.11 558.59 908.36 550.53 908.36 542.48C908.36 534.43 908.12 526.36 907.64 518.32C907.16 510.29 906.44 502.25 905.48 494.25C904.51 486.26 903.31 478.28 901.87 470.35C900.42 462.42 898.74 454.53 896.82 446.7C894.89 438.87 892.73 431.09 890.33 423.39C887.94 415.69 885.3 408.05 882.44 400.51C879.57 392.96 876.47 385.49 873.14 378.13C869.81 370.78 866.25 363.5 862.47 356.36C858.69 349.21 854.67 342.16 850.45 335.26C846.22 328.36 841.77 321.56 837.11 314.93C832.46 308.3 824.95 298.71 822.51 295.47A163.97 163.97 0 1 0 566.52 500.44Z";

    private readonly InstallOptions _options;
    private readonly bool _detectedLegacyData;
    private bool _installing;

    public Window Window { get; private set; }
    public bool InstallSucceeded { get; private set; }

    // Left rail indicators & live preview
    private Border _stepDot1, _stepDot2, _stepDot3;
    private Rectangle _stepLine1, _stepLine2;
    private TextBlock _stepNum1, _stepNum2, _stepNum3;
    private TextBlock _stepLabel1, _stepLabel2, _stepLabel3;
    private Ellipse _previewPulseDot;
    private TextBlock _previewCoordName;
    private TextBlock _previewCoordSub;
    private Border _previewCard;

    // Pages
    private UIElement _pageConfig;
    private UIElement _pageProgress;
    private UIElement _pageDone;

    // Page 1 controls
    private Border _coordInputShell;
    private TextBox _txtCoordName;
    private TextBlock _txtCoordPlaceholder;
    private TextBlock _txtCharCount;
    private TextBlock _txtCoordStatus;
    private Ellipse _coordStatusDot;
    private TextBlock _txtInstallDir;
    private TextBlock _txtDataDir;
    private Border _badgeLegacyData;
    private CheckBox _chkDesktop;
    private CheckBox _chkStartMenu;
    private CheckBox _chkStartup;
    private CheckBox _chkLaunch;

    // Page 2 controls
    private TextBlock _txtProgressPct;
    private TextBlock _txtProgressStage;
    private TextBlock _txtProgressFile;
    private Border _progressTrack;
    private Border _progressFill;
    private TextBox _txtInstallLog;

    // Page 3 controls
    private TextBlock _txtDoneTitle;
    private TextBlock _txtDoneCoordName;
    private TextBlock _txtDoneInstallDir;
    private TextBlock _txtDoneDataDir;
    private TextBlock _txtDoneShortcuts;
    private CheckBox _chkLaunchFinal;

    // Footer controls
    private TextBlock _txtFooterHint;
    private Button _btnCancel;
    private Button _btnPrimary;

    public SetupWizardWindow(InstallOptions initialOptions)
    {
        _options = initialOptions;
        bool legacy;
        string defaultData = SubwakeSetupProgram.DefaultDataDir(out legacy);
        _detectedLegacyData = legacy && string.Equals(
            System.IO.Path.GetFullPath(_options.DataDir),
            System.IO.Path.GetFullPath(defaultData),
            StringComparison.OrdinalIgnoreCase);

        string xaml = BuildWindowXaml();
        Window = (Window)XamlReader.Parse(xaml);

        BindControls();
        WireEvents();
        PopulateInitialValues();
        ShowStep(1);
        UpdateValidationState();
    }

    private void BindControls()
    {
        _stepDot1 = (Border)Window.FindName("StepDot1");
        _stepDot2 = (Border)Window.FindName("StepDot2");
        _stepDot3 = (Border)Window.FindName("StepDot3");
        _stepLine1 = (Rectangle)Window.FindName("StepLine1");
        _stepLine2 = (Rectangle)Window.FindName("StepLine2");
        _stepNum1 = (TextBlock)Window.FindName("StepNum1");
        _stepNum2 = (TextBlock)Window.FindName("StepNum2");
        _stepNum3 = (TextBlock)Window.FindName("StepNum3");
        _stepLabel1 = (TextBlock)Window.FindName("StepLabel1");
        _stepLabel2 = (TextBlock)Window.FindName("StepLabel2");
        _stepLabel3 = (TextBlock)Window.FindName("StepLabel3");

        _previewCard = (Border)Window.FindName("PreviewCard");
        _previewPulseDot = (Ellipse)Window.FindName("PreviewPulseDot");
        _previewCoordName = (TextBlock)Window.FindName("PreviewCoordName");
        _previewCoordSub = (TextBlock)Window.FindName("PreviewCoordSub");

        _pageConfig = (UIElement)Window.FindName("PageConfig");
        _pageProgress = (UIElement)Window.FindName("PageProgress");
        _pageDone = (UIElement)Window.FindName("PageDone");

        _coordInputShell = (Border)Window.FindName("CoordInputShell");
        _txtCoordName = (TextBox)Window.FindName("TxtCoordName");
        _txtCoordPlaceholder = (TextBlock)Window.FindName("TxtCoordPlaceholder");
        _txtCharCount = (TextBlock)Window.FindName("TxtCharCount");
        _txtCoordStatus = (TextBlock)Window.FindName("TxtCoordStatus");
        _coordStatusDot = (Ellipse)Window.FindName("CoordStatusDot");
        _txtInstallDir = (TextBlock)Window.FindName("TxtInstallDir");
        _txtDataDir = (TextBlock)Window.FindName("TxtDataDir");
        _badgeLegacyData = (Border)Window.FindName("BadgeLegacyData");
        _chkDesktop = (CheckBox)Window.FindName("ChkDesktop");
        _chkStartMenu = (CheckBox)Window.FindName("ChkStartMenu");
        _chkStartup = (CheckBox)Window.FindName("ChkStartup");
        _chkLaunch = (CheckBox)Window.FindName("ChkLaunch");

        _txtProgressPct = (TextBlock)Window.FindName("TxtProgressPct");
        _txtProgressStage = (TextBlock)Window.FindName("TxtProgressStage");
        _txtProgressFile = (TextBlock)Window.FindName("TxtProgressFile");
        _progressTrack = (Border)Window.FindName("ProgressTrack");
        _progressFill = (Border)Window.FindName("ProgressFill");
        _txtInstallLog = (TextBox)Window.FindName("TxtInstallLog");

        _txtDoneTitle = (TextBlock)Window.FindName("TxtDoneTitle");
        _txtDoneCoordName = (TextBlock)Window.FindName("TxtDoneCoordName");
        _txtDoneInstallDir = (TextBlock)Window.FindName("TxtDoneInstallDir");
        _txtDoneDataDir = (TextBlock)Window.FindName("TxtDoneDataDir");
        _txtDoneShortcuts = (TextBlock)Window.FindName("TxtDoneShortcuts");
        _chkLaunchFinal = (CheckBox)Window.FindName("ChkLaunchFinal");

        _txtFooterHint = (TextBlock)Window.FindName("TxtFooterHint");
        _btnCancel = (Button)Window.FindName("BtnCancel");
        _btnPrimary = (Button)Window.FindName("BtnPrimary");
    }

    private void WireEvents()
    {
        var dragLeft = (UIElement)Window.FindName("LeftRail");
        var dragTop = (UIElement)Window.FindName("TopBar");
        MouseButtonEventHandler onDrag = delegate(object s, MouseButtonEventArgs e)
        {
            if (e.LeftButton == MouseButtonState.Pressed)
            {
                try { Window.DragMove(); } catch { }
            }
        };
        if (dragLeft != null) dragLeft.MouseLeftButtonDown += onDrag;
        if (dragTop != null) dragTop.MouseLeftButtonDown += onDrag;

        var btnMin = (Button)Window.FindName("BtnMinimize");
        var btnClose = (Button)Window.FindName("BtnClose");
        if (btnMin != null) btnMin.Click += delegate { Window.WindowState = WindowState.Minimized; };
        if (btnClose != null) btnClose.Click += delegate { TryClose(); };

        var btnBrowseInstall = (Button)Window.FindName("BtnBrowseInstall");
        var btnBrowseData = (Button)Window.FindName("BtnBrowseData");
        if (btnBrowseInstall != null) btnBrowseInstall.Click += delegate { PickInstallDirectory(); };
        if (btnBrowseData != null) btnBrowseData.Click += delegate { PickDataDirectory(); };

        _btnCancel.Click += delegate { TryClose(); };
        _btnPrimary.Click += OnPrimaryClick;

        _txtCoordName.TextChanged += delegate { UpdateValidationState(); };
        _txtCoordName.GotKeyboardFocus += delegate { UpdateValidationState(); };
        _txtCoordName.LostKeyboardFocus += delegate { UpdateValidationState(); };
        _txtCoordName.KeyDown += delegate(object s, KeyEventArgs e)
        {
            if (e.Key == Key.Enter && _btnPrimary.IsEnabled && !_installing && !InstallSucceeded)
            {
                e.Handled = true;
                OnPrimaryClick(s, new RoutedEventArgs());
            }
        };

        var mainShellGrid = (Grid)Window.FindName("MainShellGrid");
        if (mainShellGrid != null)
        {
            mainShellGrid.SizeChanged += delegate
            {
                mainShellGrid.Clip = new RectangleGeometry(
                    new Rect(0, 0, mainShellGrid.ActualWidth, mainShellGrid.ActualHeight),
                    17.5,
                    17.5);
            };
        }

        Window.Loaded += delegate
        {
            if (mainShellGrid != null && mainShellGrid.ActualWidth > 0)
            {
                mainShellGrid.Clip = new RectangleGeometry(
                    new Rect(0, 0, mainShellGrid.ActualWidth, mainShellGrid.ActualHeight),
                    17.5,
                    17.5);
            }
            _txtCoordName.Focus();
            Keyboard.Focus(_txtCoordName);
        };

        Window.Closing += delegate(object s, System.ComponentModel.CancelEventArgs e)
        {
            if (_installing)
            {
                e.Cancel = true;
                MessageBox.Show("Subwake 正在安装中，请等待当前步骤完成。", "Subwake 安装程序", MessageBoxButton.OK, MessageBoxImage.Information);
            }
        };
    }

    private void PopulateInitialValues()
    {
        _txtCoordName.Text = _options.CoordinatorName ?? "";
        _txtInstallDir.Text = _options.InstallDir;
        _txtInstallDir.ToolTip = _options.InstallDir;
        _txtDataDir.Text = _options.DataDir;
        _txtDataDir.ToolTip = _options.DataDir;
        _badgeLegacyData.Visibility = _detectedLegacyData ? Visibility.Visible : Visibility.Collapsed;
        _chkDesktop.IsChecked = _options.CreateDesktopShortcut;
        _chkStartMenu.IsChecked = _options.CreateStartMenuShortcut;
        _chkStartup.IsChecked = _options.LaunchAtStartup;
        _chkLaunch.IsChecked = _options.LaunchAfterInstall;
    }

    private void TryClose()
    {
        if (_installing)
        {
            MessageBox.Show("Subwake 正在安装中，请等待当前步骤完成。", "Subwake 安装程序", MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }
        Window.Close();
    }

    private void PickInstallDirectory()
    {
        using (var dlg = new WinForms.FolderBrowserDialog())
        {
            dlg.Description = "选择 Subwake 安装目录";
            dlg.SelectedPath = _options.InstallDir;
            if (dlg.ShowDialog() == WinForms.DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                string picked = dlg.SelectedPath;
                if (!picked.EndsWith("Subwake", StringComparison.OrdinalIgnoreCase))
                {
                    picked = System.IO.Path.Combine(picked, "Subwake");
                }
                _options.InstallDir = picked;
                _txtInstallDir.Text = picked;
                _txtInstallDir.ToolTip = picked;
                UpdateValidationState();
            }
        }
    }

    private void PickDataDirectory()
    {
        using (var dlg = new WinForms.FolderBrowserDialog())
        {
            dlg.Description = "选择 Subwake 数据目录";
            dlg.SelectedPath = _options.DataDir;
            if (dlg.ShowDialog() == WinForms.DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                _options.DataDir = dlg.SelectedPath;
                _txtDataDir.Text = dlg.SelectedPath;
                _txtDataDir.ToolTip = dlg.SelectedPath;
                _badgeLegacyData.Visibility = Visibility.Collapsed;
                UpdateValidationState();
            }
        }
    }

    private static SolidColorBrush BrushFromHex(string hex)
    {
        return new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex));
    }

    private void UpdateValidationState()
    {
        if (_installing || InstallSucceeded) return;

        string raw = _txtCoordName.Text ?? "";
        _txtCoordPlaceholder.Visibility = raw.Length == 0 ? Visibility.Visible : Visibility.Collapsed;

        int charCount = SubwakeSetupProgram.CountCodePoints(raw.Trim());
        _txtCharCount.Text = charCount + " / 32";

        string cleaned;
        string err;
        bool nameOk = SubwakeSetupProgram.ValidateCoordinatorName(raw, out cleaned, out err);
        bool dirOk = !string.IsNullOrWhiteSpace(_options.InstallDir) && !string.IsNullOrWhiteSpace(_options.DataDir);
        bool focused = _txtCoordName.IsKeyboardFocused;

        if (nameOk)
        {
            _coordInputShell.BorderBrush = BrushFromHex("#34E0A1");
            _coordStatusDot.Fill = BrushFromHex("#34E0A1");
            _txtCoordStatus.Foreground = BrushFromHex("#34E0A1");
            _txtCoordStatus.Text = "总控将命名为「" + cleaned + "」，安装后全局生效";

            _previewCard.BorderBrush = BrushFromHex("#4434E0A1");
            _previewPulseDot.Fill = BrushFromHex("#34E0A1");
            _previewCoordName.Foreground = BrushFromHex("#F2F4F8");
            _previewCoordName.Text = cleaned;
            _previewCoordSub.Text = "全局总控 · 跨项目调度中枢";
        }
        else if (raw.Trim().Length == 0)
        {
            _coordInputShell.BorderBrush = focused ? BrushFromHex("#6375FF") : BrushFromHex("#2E3446");
            _coordStatusDot.Fill = BrushFromHex("#F5B041");
            _txtCoordStatus.Foreground = BrushFromHex("#F5B041");
            _txtCoordStatus.Text = "必填 · 请输入 1–32 个字符的自定义名称后方可安装";

            _previewCard.BorderBrush = BrushFromHex("#1AFFFFFF");
            _previewPulseDot.Fill = BrushFromHex("#6C7386");
            _previewCoordName.Foreground = BrushFromHex("#6C7386");
            _previewCoordName.Text = "等待为总控命名…";
            _previewCoordSub.Text = "在右侧输入后将实时预览";
        }
        else
        {
            _coordInputShell.BorderBrush = BrushFromHex("#F87171");
            _coordStatusDot.Fill = BrushFromHex("#F87171");
            _txtCoordStatus.Foreground = BrushFromHex("#F87171");
            _txtCoordStatus.Text = err;

            _previewCard.BorderBrush = BrushFromHex("#44F87171");
            _previewPulseDot.Fill = BrushFromHex("#F87171");
            _previewCoordName.Foreground = BrushFromHex("#F87171");
            _previewCoordName.Text = "名称格式无效";
            _previewCoordSub.Text = err;
        }

        bool canInstall = nameOk && dirOk;
        _btnPrimary.IsEnabled = canInstall;
        _txtFooterHint.Text = canInstall
            ? "准备就绪 · 总控将以「" + cleaned + "」身份运行"
            : "请先完成总控自定义命名";
    }

    private void ShowStep(int step)
    {
        _pageConfig.Visibility = step == 1 ? Visibility.Visible : Visibility.Collapsed;
        _pageProgress.Visibility = step == 2 ? Visibility.Visible : Visibility.Collapsed;
        _pageDone.Visibility = step == 3 ? Visibility.Visible : Visibility.Collapsed;

        ApplyStepRailVisual(_stepDot1, _stepNum1, _stepLabel1, step == 1 ? 1 : (step > 1 ? 2 : 0), "01");
        ApplyStepRailVisual(_stepDot2, _stepNum2, _stepLabel2, step == 2 ? 1 : (step > 2 ? 2 : 0), "02");
        ApplyStepRailVisual(_stepDot3, _stepNum3, _stepLabel3, step == 3 ? 2 : 0, "03");
        if (_stepLine1 != null) _stepLine1.Fill = BrushFromHex(step > 1 ? "#6634E0A1" : "#1F2433");
        if (_stepLine2 != null) _stepLine2.Fill = BrushFromHex(step > 2 ? "#6634E0A1" : "#1F2433");

        if (step == 1)
        {
            _btnCancel.Visibility = Visibility.Visible;
            _btnCancel.IsEnabled = true;
            _btnPrimary.Content = "开始安装";
            UpdateValidationState();
        }
        else if (step == 2)
        {
            _btnCancel.Visibility = Visibility.Collapsed;
            _btnPrimary.IsEnabled = false;
            _btnPrimary.Content = "正在安装…";
            _txtFooterHint.Text = "正在写入独立运行环境，请勿关闭窗口";
        }
        else
        {
            _btnCancel.Visibility = Visibility.Collapsed;
            _btnPrimary.IsEnabled = true;
            _btnPrimary.Content = "完成并启动";
            _txtFooterHint.Text = "后续可随时在「设置 → 常规与外观」中修改总控名";
        }
    }

    // state: 0 = upcoming, 1 = active, 2 = done
    private static void ApplyStepRailVisual(Border dot, TextBlock num, TextBlock label, int state, string indexText)
    {
        if (state == 2)
        {
            dot.Background = BrushFromHex("#2434E0A1");
            dot.BorderBrush = BrushFromHex("#34E0A1");
            num.Foreground = BrushFromHex("#34E0A1");
            num.Text = "✓";
            label.Foreground = BrushFromHex("#DCE2EE");
            label.FontWeight = FontWeights.Medium;
        }
        else if (state == 1)
        {
            dot.Background = BrushFromHex("#2A6375FF");
            dot.BorderBrush = BrushFromHex("#6375FF");
            num.Foreground = BrushFromHex("#F2F4F8");
            num.Text = indexText;
            label.Foreground = BrushFromHex("#F2F4F8");
            label.FontWeight = FontWeights.SemiBold;
        }
        else
        {
            dot.Background = BrushFromHex("#141720");
            dot.BorderBrush = BrushFromHex("#242938");
            num.Foreground = BrushFromHex("#6C7386");
            num.Text = indexText;
            label.Foreground = BrushFromHex("#6C7386");
            label.FontWeight = FontWeights.Normal;
        }
    }

    private void OnPrimaryClick(object sender, RoutedEventArgs e)
    {
        if (InstallSucceeded)
        {
            if (_chkLaunchFinal.IsChecked == true)
            {
                try
                {
                    InstallEngine.LaunchInstalledApp(_options.InstallDir);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("无法启动 Subwake: " + ex.Message, "Subwake", MessageBoxButton.OK, MessageBoxImage.Warning);
                }
            }
            Window.Close();
            return;
        }

        string cleaned;
        string err;
        if (!SubwakeSetupProgram.ValidateCoordinatorName(_txtCoordName.Text, out cleaned, out err))
        {
            MessageBox.Show(err, "请先输入总控名称", MessageBoxButton.OK, MessageBoxImage.Warning);
            _txtCoordName.Focus();
            return;
        }

        _options.CoordinatorName = cleaned;
        _options.CreateDesktopShortcut = _chkDesktop.IsChecked == true;
        _options.CreateStartMenuShortcut = _chkStartMenu.IsChecked == true;
        _options.LaunchAtStartup = _chkStartup.IsChecked == true;
        _options.LaunchAfterInstall = _chkLaunch.IsChecked == true;

        _installing = true;
        _txtInstallLog.Clear();
        UpdateProgressVisual(0, "正在初始化安装任务…", "");
        ShowStep(2);

        Thread worker = new Thread(RunInstallWorker);
        worker.IsBackground = true;
        worker.Start();
    }

    private void UpdateProgressVisual(int pct, string stageText, string detailText)
    {
        int clamped = Math.Max(0, Math.Min(100, pct));
        _txtProgressPct.Text = clamped + "%";
        _txtProgressStage.Text = stageText;
        _txtProgressFile.Text = detailText;

        double trackWidth = _progressTrack.ActualWidth;
        if (trackWidth <= 10) trackWidth = 480;
        double targetWidth = Math.Max(clamped > 0 ? 10 : 0, (trackWidth * clamped) / 100.0);
        _progressFill.Width = targetWidth;
    }

    private void RunInstallWorker()
    {
        string lastLogged = null;
        try
        {
            InstallEngine.Execute(_options, delegate(int pct, string message)
            {
                string stage;
                string detail = "";
                if (message.StartsWith("释放文件: "))
                {
                    stage = "正在释放独立运行环境与核心组件…";
                    detail = message.Substring("释放文件: ".Length);
                }
                else
                {
                    stage = message;
                }
                bool logLine = (message != lastLogged) && (!message.StartsWith("释放文件: ") || pct % 15 == 0 || pct >= 86);
                if (logLine) lastLogged = message;

                Window.Dispatcher.BeginInvoke((Action)delegate
                {
                    UpdateProgressVisual(pct, stage, detail);
                    if (logLine)
                    {
                        _txtInstallLog.AppendText(string.Format("[{0,3}%]  {1}{2}", pct, message, Environment.NewLine));
                        _txtInstallLog.ScrollToEnd();
                    }
                });
            });

            Window.Dispatcher.BeginInvoke((Action)delegate
            {
                _installing = false;
                InstallSucceeded = true;
                PopulateDonePage();
                ShowStep(3);
            });
        }
        catch (Exception ex)
        {
            Window.Dispatcher.BeginInvoke((Action)delegate
            {
                _installing = false;
                _txtInstallLog.AppendText("ERROR: " + ex.Message + Environment.NewLine);
                MessageBox.Show("安装过程中发生错误：" + Environment.NewLine + ex.Message,
                    "Subwake 安装失败", MessageBoxButton.OK, MessageBoxImage.Error);
                ShowStep(1);
            });
        }
    }

    private void PopulateDonePage()
    {
        _txtDoneTitle.Text = "总控「" + _options.CoordinatorName + "」已准备就绪";
        _txtDoneCoordName.Text = _options.CoordinatorName;
        _txtDoneInstallDir.Text = _options.InstallDir;
        _txtDoneDataDir.Text = _options.DataDir;

        var shortcuts = new List<string>();
        if (_options.CreateDesktopShortcut) shortcuts.Add("桌面快捷方式");
        if (_options.CreateStartMenuShortcut) shortcuts.Add("开始菜单");
        if (_options.LaunchAtStartup) shortcuts.Add("开机自启");
        _txtDoneShortcuts.Text = shortcuts.Count > 0 ? string.Join(" · ", shortcuts.ToArray()) : "仅保留安装目录启动";

        _chkLaunchFinal.IsChecked = _options.LaunchAfterInstall;
        _chkLaunchFinal.Checked += delegate { _btnPrimary.Content = "完成并启动"; };
        _chkLaunchFinal.Unchecked += delegate { _btnPrimary.Content = "完成"; };
        _btnPrimary.Content = _options.LaunchAfterInstall ? "完成并启动" : "完成";
    }

    internal void RunPreviewSnapshotExport(string outputDir)
    {
        Directory.CreateDirectory(outputDir);
        Window.WindowStartupLocation = WindowStartupLocation.Manual;
        Window.Left = -32000;
        Window.Top = -32000;
        Window.ShowActivated = false;
        Window.Show();

        // Snapshot 1: Step 1 empty (required state)
        _txtCoordName.Text = "";
        ShowStep(1);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "step1-empty.png"));

        // Snapshot 2: Step 1 filled with custom coordinator name
        _txtCoordName.Text = "阿醒";
        UpdateValidationState();
        SaveWindowPng(System.IO.Path.Combine(outputDir, "step1-filled.png"));

        // Snapshot 3: Step 2 installing
        _options.CoordinatorName = "阿醒";
        ShowStep(2);
        UpdateProgressVisual(68, "正在释放独立运行环境与核心组件…", "app/resources/app/dist/assets/index.js");
        _txtInstallLog.Text =
            "[  3%]  校验总控名称「阿醒」与目标路径\r\n" +
            "[  6%]  解析内嵌安装载荷\r\n" +
            "[ 18%]  准备运行环境安装包...\r\n" +
            "[ 45%]  释放文件: app/SubwakeApp.exe\r\n" +
            "[ 68%]  释放文件: backend/codey-backend.exe\r\n";
        SaveWindowPng(System.IO.Path.Combine(outputDir, "step2-progress.png"));

        // Snapshot 4: Step 3 completed
        InstallSucceeded = true;
        PopulateDonePage();
        ShowStep(3);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "step3-done.png"));

        Window.Close();
    }

    private void SaveWindowPng(string filePath)
    {
        Window.UpdateLayout();
        var root = (FrameworkElement)Window.Content;
        root.Measure(new Size(Window.Width, Window.Height));
        root.Arrange(new Rect(0, 0, Window.Width, Window.Height));
        root.UpdateLayout();

        int w = (int)Math.Ceiling(Window.Width);
        int h = (int)Math.Ceiling(Window.Height);
        var rtb = new RenderTargetBitmap(w, h, 96, 96, PixelFormats.Pbgra32);
        rtb.Render(root);

        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(rtb));
        using (var fs = File.Create(filePath))
        {
            encoder.Save(fs);
        }
    }

    private static string BuildWindowXaml()
    {
        return @"<Window xmlns=""http://schemas.microsoft.com/winfx/2006/xaml/presentation""
        xmlns:x=""http://schemas.microsoft.com/winfx/2006/xaml""
        Title=""Subwake 安装向导""
        Width=""880"" Height=""596""
        WindowStartupLocation=""CenterScreen""
        WindowStyle=""None""
        AllowsTransparency=""True""
        Background=""Transparent""
        ResizeMode=""NoResize""
        UseLayoutRounding=""True""
        SnapsToDevicePixels=""True""
        TextOptions.TextFormattingMode=""Ideal""
        TextOptions.TextRenderingMode=""ClearType""
        FontFamily=""Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI"">

  <Window.Resources>
    <LinearGradientBrush x:Key=""PrismBrush"" StartPoint=""0,0"" EndPoint=""1,1"">
      <GradientStop Color=""#34E0A1"" Offset=""0.0""/>
      <GradientStop Color=""#38BDF8"" Offset=""0.52""/>
      <GradientStop Color=""#6375FF"" Offset=""1.0""/>
    </LinearGradientBrush>

    <LinearGradientBrush x:Key=""PrismBrushHover"" StartPoint=""0,0"" EndPoint=""1,1"">
      <GradientStop Color=""#4EEBB1"" Offset=""0.0""/>
      <GradientStop Color=""#56CAF9"" Offset=""0.52""/>
      <GradientStop Color=""#7989FF"" Offset=""1.0""/>
    </LinearGradientBrush>

    <!-- Titlebar icon button -->
    <Style x:Key=""WinCtrlBtn"" TargetType=""Button"">
      <Setter Property=""Width"" Value=""30""/>
      <Setter Property=""Height"" Value=""28""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#8E95A8""/>
      <Setter Property=""FontSize"" Value=""12""/>
      <Setter Property=""BorderThickness"" Value=""0""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""7"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#1F2433""/>
                <Setter Property=""Foreground"" Value=""#F2F4F8""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <Style x:Key=""WinCloseBtn"" TargetType=""Button"" BasedOn=""{StaticResource WinCtrlBtn}"">
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""7"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#3A1D24""/>
                <Setter Property=""Foreground"" Value=""#FB7185""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Secondary pill button -->
    <Style x:Key=""GhostBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""36""/>
      <Setter Property=""Padding"" Value=""16,0""/>
      <Setter Property=""Background"" Value=""#191D28""/>
      <Setter Property=""Foreground"" Value=""#C5CBD9""/>
      <Setter Property=""BorderBrush"" Value=""#262C3D""/>
      <Setter Property=""BorderThickness"" Value=""1""/>
      <Setter Property=""FontSize"" Value=""13""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" BorderBrush=""{TemplateBinding BorderBrush}"" BorderThickness=""{TemplateBinding BorderThickness}"" CornerRadius=""10"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#232838""/>
                <Setter TargetName=""bd"" Property=""BorderBrush"" Value=""#363E54""/>
                <Setter Property=""Foreground"" Value=""#F2F4F8""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Small inline browse button -->
    <Style x:Key=""PathBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""26""/>
      <Setter Property=""Padding"" Value=""11,0""/>
      <Setter Property=""Background"" Value=""#202534""/>
      <Setter Property=""Foreground"" Value=""#CBD2E0""/>
      <Setter Property=""BorderBrush"" Value=""#2C3347""/>
      <Setter Property=""BorderThickness"" Value=""1""/>
      <Setter Property=""FontSize"" Value=""11.5""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" BorderBrush=""{TemplateBinding BorderBrush}"" BorderThickness=""1"" CornerRadius=""7"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#2A3145""/>
                <Setter TargetName=""bd"" Property=""BorderBrush"" Value=""#424C69""/>
                <Setter Property=""Foreground"" Value=""#FFFFFF""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Signature Prism Primary CTA -->
    <Style x:Key=""PrimaryBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""38""/>
      <Setter Property=""MinWidth"" Value=""130""/>
      <Setter Property=""Padding"" Value=""22,0""/>
      <Setter Property=""Foreground"" Value=""#080B10""/>
      <Setter Property=""FontSize"" Value=""13.5""/>
      <Setter Property=""FontWeight"" Value=""Bold""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{StaticResource PrismBrush}"" CornerRadius=""10"" Padding=""{TemplateBinding Padding}"">
              <Border.Effect>
                <DropShadowEffect x:Name=""glow"" Color=""#34E0A1"" BlurRadius=""18"" ShadowDepth=""0"" Opacity=""0.32""/>
              </Border.Effect>
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""{StaticResource PrismBrushHover}""/>
              </Trigger>
              <Trigger Property=""IsEnabled"" Value=""False"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#202431""/>
                <Setter TargetName=""bd"" Property=""Effect"" Value=""{x:Null}""/>
                <Setter Property=""Foreground"" Value=""#5E6578""/>
                <Setter Property=""Cursor"" Value=""Arrow""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Sleek Toggle Pill CheckBox -->
    <Style x:Key=""TogglePillCheck"" TargetType=""CheckBox"">
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Foreground"" Value=""#B7BECE""/>
      <Setter Property=""FontSize"" Value=""12.5""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""CheckBox"">
            <Border x:Name=""pill"" Background=""#161922"" BorderBrush=""#242938"" BorderThickness=""1"" CornerRadius=""10"" Padding=""12,9"">
              <Grid>
                <Grid.ColumnDefinitions>
                  <ColumnDefinition Width=""Auto""/>
                  <ColumnDefinition Width=""*""/>
                </Grid.ColumnDefinitions>
                <Border x:Name=""box"" Width=""17"" Height=""17"" CornerRadius=""5"" Background=""#0E1017"" BorderBrush=""#363E54"" BorderThickness=""1.2"" VerticalAlignment=""Center"" Margin=""0,0,10,0"">
                  <Path x:Name=""chk"" Data=""M1,5.2 L4.1,8.3 L9.8,2.1"" Stroke=""#090C11"" StrokeThickness=""2.0"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" HorizontalAlignment=""Center"" VerticalAlignment=""Center"" Visibility=""Collapsed""/>
                </Border>
                <ContentPresenter Grid.Column=""1"" VerticalAlignment=""Center""/>
              </Grid>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsChecked"" Value=""True"">
                <Setter TargetName=""pill"" Property=""Background"" Value=""#142422""/>
                <Setter TargetName=""pill"" Property=""BorderBrush"" Value=""#4D34E0A1""/>
                <Setter TargetName=""box"" Property=""Background"" Value=""#34E0A1""/>
                <Setter TargetName=""box"" Property=""BorderBrush"" Value=""#34E0A1""/>
                <Setter TargetName=""chk"" Property=""Visibility"" Value=""Visible""/>
                <Setter Property=""Foreground"" Value=""#EEF3F9""/>
              </Trigger>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""pill"" Property=""BorderBrush"" Value=""#4B5675""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <!-- Outer Shadow Padding -->
  <Grid Margin=""18"">
    <Border CornerRadius=""18"" Background=""#13151C"" BorderBrush=""#232836"" BorderThickness=""1"" ClipToBounds=""True"">
      <Border.Effect>
        <DropShadowEffect Color=""#000000"" BlurRadius=""28"" ShadowDepth=""8"" Opacity=""0.68""/>
      </Border.Effect>

      <Grid x:Name=""MainShellGrid"">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width=""292""/>
          <ColumnDefinition Width=""*""/>
        </Grid.ColumnDefinitions>

        <!-- LEFT BRAND RAIL -->
        <Grid x:Name=""LeftRail"" Grid.Column=""0"" Background=""#0B0C10"" ClipToBounds=""True"">
          <!-- Ambient Aurora Glows -->
          <Ellipse Width=""320"" Height=""320"" HorizontalAlignment=""Left"" VerticalAlignment=""Top"" Margin=""-130,-110,0,0"" IsHitTestVisible=""False"">
            <Ellipse.Fill>
              <RadialGradientBrush>
                <GradientStop Color=""#2634E0A1"" Offset=""0""/>
                <GradientStop Color=""#0034E0A1"" Offset=""1""/>
              </RadialGradientBrush>
            </Ellipse.Fill>
          </Ellipse>
          <Ellipse Width=""300"" Height=""300"" HorizontalAlignment=""Right"" VerticalAlignment=""Bottom"" Margin=""0,0,-120,-100"" IsHitTestVisible=""False"">
            <Ellipse.Fill>
              <RadialGradientBrush>
                <GradientStop Color=""#286375FF"" Offset=""0""/>
                <GradientStop Color=""#006375FF"" Offset=""1""/>
              </RadialGradientBrush>
            </Ellipse.Fill>
          </Ellipse>

          <!-- Hairline Right Separator -->
          <Border HorizontalAlignment=""Right"" Width=""1"" Background=""#1AFFFFFF""/>

          <Grid Margin=""28,30,26,26"">
            <Grid.RowDefinitions>
              <RowDefinition Height=""Auto""/>
              <RowDefinition Height=""*""/>
              <RowDefinition Height=""Auto""/>
            </Grid.RowDefinitions>

            <!-- Brand Identity -->
            <StackPanel Grid.Row=""0"">
              <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                <Border Width=""46"" Height=""46"" CornerRadius=""13"" Background=""#131824"" BorderBrush=""#2834E0A1"" BorderThickness=""1"">
                  <Border.Effect>
                    <DropShadowEffect Color=""#34E0A1"" BlurRadius=""20"" ShadowDepth=""0"" Opacity=""0.28""/>
                  </Border.Effect>
                  <Viewbox Width=""28"" Height=""28"">
                    <Canvas Width=""1024"" Height=""1024"">
                      <Path Data=""" + SubwakeMarkPathData + @""" Fill=""{StaticResource PrismBrush}""/>
                    </Canvas>
                  </Viewbox>
                </Border>
                <StackPanel Margin=""13,1,0,0"" VerticalAlignment=""Center"">
                  <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                    <TextBlock Text=""Subwake"" FontSize=""21"" FontWeight=""Bold"" Foreground=""#F4F6FB""/>
                    <Border Background=""#1C2434"" BorderBrush=""#2D384F"" BorderThickness=""1"" CornerRadius=""6"" Padding=""6,1.5"" Margin=""8,2,0,0"" VerticalAlignment=""Center"">
                      <TextBlock Text=""v" + SubwakeSetupProgram.AppVersion + @""" FontSize=""10.5"" FontWeight=""SemiBold"" Foreground=""#34E0A1""/>
                    </Border>
                  </StackPanel>
                  <TextBlock Text=""多模型协同桌面工作区"" FontSize=""12"" Foreground=""#8890A4"" Margin=""0,2,0,0""/>
                </StackPanel>
              </StackPanel>

              <!-- Step Journey -->
              <StackPanel Margin=""2,34,0,0"">
                <TextBlock Text=""安装流程"" FontSize=""11"" FontWeight=""SemiBold"" Foreground=""#5C6376"" Margin=""0,0,0,14""/>

                <Grid Margin=""0,0,0,4"">
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""28""/>
                    <ColumnDefinition Width=""*""/>
                  </Grid.ColumnDefinitions>
                  <Border x:Name=""StepDot1"" Width=""26"" Height=""26"" CornerRadius=""13"" BorderThickness=""1.2"">
                    <TextBlock x:Name=""StepNum1"" Text=""01"" FontSize=""10.5"" FontWeight=""Bold"" HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
                  </Border>
                  <StackPanel Grid.Column=""1"" Margin=""12,0,0,0"" VerticalAlignment=""Center"">
                    <TextBlock x:Name=""StepLabel1"" Text=""命名总控与配置"" FontSize=""13""/>
                  </StackPanel>
                </Grid>

                <Rectangle x:Name=""StepLine1"" Width=""1.5"" Height=""22"" Fill=""#1F2433"" HorizontalAlignment=""Left"" Margin=""12.5,2,0,2""/>

                <Grid Margin=""0,0,0,4"">
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""28""/>
                    <ColumnDefinition Width=""*""/>
                  </Grid.ColumnDefinitions>
                  <Border x:Name=""StepDot2"" Width=""26"" Height=""26"" CornerRadius=""13"" BorderThickness=""1.2"">
                    <TextBlock x:Name=""StepNum2"" Text=""02"" FontSize=""10.5"" FontWeight=""Bold"" HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
                  </Border>
                  <StackPanel Grid.Column=""1"" Margin=""12,0,0,0"" VerticalAlignment=""Center"">
                    <TextBlock x:Name=""StepLabel2"" Text=""释放独立运行环境"" FontSize=""13""/>
                  </StackPanel>
                </Grid>

                <Rectangle x:Name=""StepLine2"" Width=""1.5"" Height=""22"" Fill=""#1F2433"" HorizontalAlignment=""Left"" Margin=""12.5,2,0,2""/>

                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""28""/>
                    <ColumnDefinition Width=""*""/>
                  </Grid.ColumnDefinitions>
                  <Border x:Name=""StepDot3"" Width=""26"" Height=""26"" CornerRadius=""13"" BorderThickness=""1.2"">
                    <TextBlock x:Name=""StepNum3"" Text=""03"" FontSize=""10.5"" FontWeight=""Bold"" HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
                  </Border>
                  <StackPanel Grid.Column=""1"" Margin=""12,0,0,0"" VerticalAlignment=""Center"">
                    <TextBlock x:Name=""StepLabel3"" Text=""就绪并启动"" FontSize=""13""/>
                  </StackPanel>
                </Grid>
              </StackPanel>
            </StackPanel>

            <!-- Live Coordinator Preview Card -->
            <Border x:Name=""PreviewCard"" Grid.Row=""2"" Background=""#12151E"" BorderBrush=""#1AFFFFFF"" BorderThickness=""1"" CornerRadius=""14"" Padding=""14,13"">
              <StackPanel>
                <TextBlock Text=""总控身份预览"" FontSize=""10.5"" FontWeight=""SemiBold"" Foreground=""#646C82"" Margin=""0,0,0,10""/>
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""Auto""/>
                    <ColumnDefinition Width=""*""/>
                  </Grid.ColumnDefinitions>
                  <Border Width=""34"" Height=""34"" CornerRadius=""10"" Background=""#1A2030"" BorderBrush=""#283249"" BorderThickness=""1"">
                    <Grid>
                      <Viewbox Width=""18"" Height=""18"">
                        <Canvas Width=""1024"" Height=""1024"">
                          <Path Data=""" + SubwakeMarkPathData + @""" Fill=""{StaticResource PrismBrush}""/>
                        </Canvas>
                      </Viewbox>
                      <Ellipse x:Name=""PreviewPulseDot"" Width=""8"" Height=""8"" Fill=""#6C7386"" Stroke=""#12151E"" StrokeThickness=""1.5"" HorizontalAlignment=""Right"" VerticalAlignment=""Bottom"" Margin=""0,0,-2,-2""/>
                    </Grid>
                  </Border>
                  <StackPanel Grid.Column=""1"" Margin=""11,0,0,0"" VerticalAlignment=""Center"">
                    <TextBlock x:Name=""PreviewCoordName"" Text=""等待为总控命名…"" FontSize=""13.5"" FontWeight=""SemiBold"" Foreground=""#6C7386"" TextTrimming=""CharacterEllipsis""/>
                    <TextBlock x:Name=""PreviewCoordSub"" Text=""在右侧输入后将实时预览"" FontSize=""11"" Foreground=""#687085"" Margin=""0,2,0,0"" TextTrimming=""CharacterEllipsis""/>
                  </StackPanel>
                </Grid>
              </StackPanel>
            </Border>
          </Grid>
        </Grid>

        <!-- RIGHT CONTENT STAGE -->
        <Grid Grid.Column=""1"" Background=""#13151C"">
          <Grid.RowDefinitions>
            <RowDefinition Height=""44""/>
            <RowDefinition Height=""*""/>
            <RowDefinition Height=""68""/>
          </Grid.RowDefinitions>

          <!-- Custom Top Drag Bar + Window Controls -->
          <Grid x:Name=""TopBar"" Grid.Row=""0"" Background=""Transparent"">
            <StackPanel Orientation=""Horizontal"" HorizontalAlignment=""Right"" VerticalAlignment=""Center"" Margin=""0,0,14,0"">
              <Button x:Name=""BtnMinimize"" Style=""{StaticResource WinCtrlBtn}"" Content=""─"" ToolTip=""最小化"" Margin=""0,0,4,0""/>
              <Button x:Name=""BtnClose"" Style=""{StaticResource WinCloseBtn}"" Content=""✕"" ToolTip=""关闭""/>
            </StackPanel>
          </Grid>

          <!-- STEP 1: CONFIGURATION -->
          <Grid x:Name=""PageConfig"" Grid.Row=""1"" Margin=""34,4,34,12"">
            <StackPanel>
              <TextBlock Text=""为你的总控起个名字"" FontSize=""22"" FontWeight=""Bold"" Foreground=""#F4F6FB""/>
              <TextBlock Text=""安装完成后，全局总控将在侧边栏、对话标题、通知与提示词身份中统一使用此名称。"" FontSize=""12.5"" Foreground=""#8E95A8"" Margin=""0,6,0,20"" TextWrapping=""Wrap""/>

              <!-- Hero Required Coordinator Name Input -->
              <StackPanel Margin=""0,0,0,18"">
                <Grid Margin=""0,0,0,8"">
                  <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                    <TextBlock Text=""总控自定义名称"" FontSize=""13"" FontWeight=""SemiBold"" Foreground=""#E4E8F2""/>
                    <Border Background=""#2E1A22"" BorderBrush=""#55F87171"" BorderThickness=""1"" CornerRadius=""5"" Padding=""6,1"" Margin=""8,0,0,0"" VerticalAlignment=""Center"">
                      <TextBlock Text=""必填"" FontSize=""10.5"" FontWeight=""Bold"" Foreground=""#FCA5A5""/>
                    </Border>
                  </StackPanel>
                  <TextBlock x:Name=""TxtCharCount"" Text=""0 / 32"" FontSize=""11.5"" Foreground=""#687085"" HorizontalAlignment=""Right"" VerticalAlignment=""Center""/>
                </Grid>

                <Border x:Name=""CoordInputShell"" Background=""#0E1017"" BorderBrush=""#2E3446"" BorderThickness=""1.5"" CornerRadius=""12"" Height=""48"" Padding=""14,0"">
                  <Grid VerticalAlignment=""Center"">
                    <TextBlock x:Name=""TxtCoordPlaceholder"" Text=""输入自定义总控名，例如：阿醒、小舟、Jarvis、Nova…"" FontSize=""14.5"" Foreground=""#52596E"" VerticalAlignment=""Center"" IsHitTestVisible=""False"" Margin=""2,0,0,0""/>
                    <TextBox x:Name=""TxtCoordName"" Background=""Transparent"" BorderThickness=""0"" Foreground=""#F4F6FB"" CaretBrush=""#34E0A1"" SelectionBrush=""#4434E0A1"" FontSize=""15"" FontWeight=""Medium"" MaxLength=""32"" VerticalContentAlignment=""Center""/>
                  </Grid>
                </Border>

                <StackPanel Orientation=""Horizontal"" Margin=""2,8,0,0"" VerticalAlignment=""Center"">
                  <Ellipse x:Name=""CoordStatusDot"" Width=""6.5"" Height=""6.5"" Fill=""#F5B041"" VerticalAlignment=""Center"" Margin=""0,0,7,0""/>
                  <TextBlock x:Name=""TxtCoordStatus"" Text=""必填 · 请输入 1–32 个字符的自定义名称后方可安装"" FontSize=""11.8"" Foreground=""#F5B041""/>
                </StackPanel>
              </StackPanel>

              <!-- Unified Directory Card -->
              <Border Background=""#171A24"" BorderBrush=""#222736"" BorderThickness=""1"" CornerRadius=""13"" Padding=""16,12"" Margin=""0,0,0,16"">
                <StackPanel>
                  <!-- Install Dir Row -->
                  <Grid>
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition Width=""*""/>
                      <ColumnDefinition Width=""Auto""/>
                    </Grid.ColumnDefinitions>
                    <StackPanel VerticalAlignment=""Center"" Margin=""0,0,12,0"">
                      <TextBlock Text=""安装位置"" FontSize=""11.5"" FontWeight=""SemiBold"" Foreground=""#9AA2B6""/>
                      <TextBlock x:Name=""TxtInstallDir"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.8"" Foreground=""#DCE2EE"" Margin=""0,3,0,0"" TextTrimming=""CharacterEllipsis""/>
                    </StackPanel>
                    <Button x:Name=""BtnBrowseInstall"" Grid.Column=""1"" Style=""{StaticResource PathBtn}"" Content=""更改"" VerticalAlignment=""Center""/>
                  </Grid>

                  <Border Height=""1"" Background=""#17FFFFFF"" Margin=""0,11""/>

                  <!-- Data Dir Row -->
                  <Grid>
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition Width=""*""/>
                      <ColumnDefinition Width=""Auto""/>
                    </Grid.ColumnDefinitions>
                    <StackPanel VerticalAlignment=""Center"" Margin=""0,0,12,0"">
                      <StackPanel Orientation=""Horizontal"">
                        <TextBlock Text=""数据目录"" FontSize=""11.5"" FontWeight=""SemiBold"" Foreground=""#9AA2B6""/>
                        <Border x:Name=""BadgeLegacyData"" Background=""#162D27"" BorderBrush=""#4434E0A1"" BorderThickness=""1"" CornerRadius=""5"" Padding=""6,0.5"" Margin=""8,0,0,0"" Visibility=""Collapsed"">
                          <TextBlock Text=""检测到已有数据 · 无缝保留"" FontSize=""10"" FontWeight=""SemiBold"" Foreground=""#34E0A1""/>
                        </Border>
                      </StackPanel>
                      <TextBlock x:Name=""TxtDataDir"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.8"" Foreground=""#DCE2EE"" Margin=""0,3,0,0"" TextTrimming=""CharacterEllipsis""/>
                    </StackPanel>
                    <Button x:Name=""BtnBrowseData"" Grid.Column=""1"" Style=""{StaticResource PathBtn}"" Content=""更改"" VerticalAlignment=""Center""/>
                  </Grid>
                </StackPanel>
              </Border>

              <!-- 2x2 Pill Options -->
              <Grid>
                <Grid.ColumnDefinitions>
                  <ColumnDefinition Width=""*""/>
                  <ColumnDefinition Width=""10""/>
                  <ColumnDefinition Width=""*""/>
                </Grid.ColumnDefinitions>
                <Grid.RowDefinitions>
                  <RowDefinition Height=""Auto""/>
                  <RowDefinition Height=""10""/>
                  <RowDefinition Height=""Auto""/>
                </Grid.RowDefinitions>

                <CheckBox x:Name=""ChkDesktop"" Grid.Row=""0"" Grid.Column=""0"" Style=""{StaticResource TogglePillCheck}"" Content=""创建桌面快捷方式""/>
                <CheckBox x:Name=""ChkStartMenu"" Grid.Row=""0"" Grid.Column=""2"" Style=""{StaticResource TogglePillCheck}"" Content=""创建开始菜单入口""/>
                <CheckBox x:Name=""ChkStartup"" Grid.Row=""2"" Grid.Column=""0"" Style=""{StaticResource TogglePillCheck}"" Content=""开机自动启动""/>
                <CheckBox x:Name=""ChkLaunch"" Grid.Row=""2"" Grid.Column=""2"" Style=""{StaticResource TogglePillCheck}"" Content=""安装完成后立即启动""/>
              </Grid>
            </StackPanel>
          </Grid>

          <!-- STEP 2: INSTALLING -->
          <Grid x:Name=""PageProgress"" Grid.Row=""1"" Margin=""34,12,34,12"" Visibility=""Collapsed"">
            <Grid.RowDefinitions>
              <RowDefinition Height=""Auto""/>
              <RowDefinition Height=""Auto""/>
              <RowDefinition Height=""*""/>
            </Grid.RowDefinitions>

            <Grid Grid.Row=""0"" Margin=""0,4,0,18"">
              <StackPanel>
                <TextBlock Text=""正在安装 Subwake"" FontSize=""22"" FontWeight=""Bold"" Foreground=""#F4F6FB""/>
                <TextBlock x:Name=""TxtProgressStage"" Text=""正在初始化安装任务…"" FontSize=""13"" Foreground=""#A1A7B8"" Margin=""0,6,0,0""/>
              </StackPanel>
              <TextBlock x:Name=""TxtProgressPct"" Text=""0%"" FontSize=""30"" FontWeight=""Bold"" Foreground=""#34E0A1"" HorizontalAlignment=""Right"" VerticalAlignment=""Center""/>
            </Grid>

            <!-- Custom Glowing Progress Bar -->
            <StackPanel Grid.Row=""1"" Margin=""0,0,0,18"">
              <Border x:Name=""ProgressTrack"" Height=""9"" Background=""#1D2130"" CornerRadius=""4.5"" ClipToBounds=""True"">
                <Border x:Name=""ProgressFill"" HorizontalAlignment=""Left"" Width=""0"" Height=""9"" CornerRadius=""4.5"" Background=""{StaticResource PrismBrush}""/>
              </Border>
              <TextBlock x:Name=""TxtProgressFile"" Text="""" FontFamily=""Consolas"" FontSize=""11"" Foreground=""#687085"" Margin=""2,8,0,0"" TextTrimming=""CharacterEllipsis""/>
            </StackPanel>

            <!-- Terminal Milestone Feed -->
            <Border Grid.Row=""2"" Background=""#0E1016"" BorderBrush=""#1E2332"" BorderThickness=""1"" CornerRadius=""12"" Padding=""14,12"">
              <TextBox x:Name=""TxtInstallLog"" Background=""Transparent"" BorderThickness=""0"" Foreground=""#95A0B8"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.5"" IsReadOnly=""True"" AcceptsReturn=""True"" TextWrapping=""Wrap"" VerticalScrollBarVisibility=""Auto""/>
            </Border>
          </Grid>

          <!-- STEP 3: DONE -->
          <Grid x:Name=""PageDone"" Grid.Row=""1"" Margin=""34,8,34,12"" Visibility=""Collapsed"">
            <StackPanel>
              <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"" Margin=""0,6,0,18"">
                <Border Width=""50"" Height=""50"" CornerRadius=""25"" Background=""#1E34E0A1"" BorderBrush=""#5534E0A1"" BorderThickness=""1.4"">
                  <Border.Effect>
                    <DropShadowEffect Color=""#34E0A1"" BlurRadius=""18"" ShadowDepth=""0"" Opacity=""0.38""/>
                  </Border.Effect>
                  <Path Data=""M2,10.5 L8.5,17 L21.5,3"" Stroke=""#34E0A1"" StrokeThickness=""3"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
                </Border>
                <StackPanel Margin=""16,0,0,0"" VerticalAlignment=""Center"">
                  <TextBlock x:Name=""TxtDoneTitle"" Text=""Subwake 安装完成"" FontSize=""21"" FontWeight=""Bold"" Foreground=""#F4F6FB""/>
                  <TextBlock Text=""独立运行环境、Rust 本地后端与总控身份配置均已就绪。"" FontSize=""12.5"" Foreground=""#8E95A8"" Margin=""0,4,0,0""/>
                </StackPanel>
              </StackPanel>

              <Border Background=""#171A24"" BorderBrush=""#222736"" BorderThickness=""1"" CornerRadius=""14"" Padding=""18,16"" Margin=""0,0,0,18"">
                <StackPanel>
                  <Grid Margin=""0,0,0,11"">
                    <TextBlock Text=""全局总控名称"" FontSize=""12"" Foreground=""#7C849A""/>
                    <TextBlock x:Name=""TxtDoneCoordName"" FontSize=""13"" FontWeight=""Bold"" Foreground=""#34E0A1"" HorizontalAlignment=""Right""/>
                  </Grid>
                  <Border Height=""1"" Background=""#14FFFFFF"" Margin=""0,0,0,11""/>
                  <Grid Margin=""0,0,0,11"">
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition Width=""96""/>
                      <ColumnDefinition Width=""*""/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Text=""安装目录"" FontSize=""12"" Foreground=""#7C849A""/>
                    <TextBlock x:Name=""TxtDoneInstallDir"" Grid.Column=""1"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.8"" Foreground=""#DCE2EE"" TextAlignment=""Right"" TextTrimming=""CharacterEllipsis""/>
                  </Grid>
                  <Border Height=""1"" Background=""#14FFFFFF"" Margin=""0,0,0,11""/>
                  <Grid Margin=""0,0,0,11"">
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition Width=""96""/>
                      <ColumnDefinition Width=""*""/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Text=""数据目录"" FontSize=""12"" Foreground=""#7C849A""/>
                    <TextBlock x:Name=""TxtDoneDataDir"" Grid.Column=""1"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.8"" Foreground=""#DCE2EE"" TextAlignment=""Right"" TextTrimming=""CharacterEllipsis""/>
                  </Grid>
                  <Border Height=""1"" Background=""#14FFFFFF"" Margin=""0,0,0,11""/>
                  <Grid>
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition Width=""96""/>
                      <ColumnDefinition Width=""*""/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Text=""快捷方式"" FontSize=""12"" Foreground=""#7C849A""/>
                    <TextBlock x:Name=""TxtDoneShortcuts"" Grid.Column=""1"" FontSize=""12"" Foreground=""#C5CBD9"" TextAlignment=""Right"" TextTrimming=""CharacterEllipsis""/>
                  </Grid>
                </StackPanel>
              </Border>

              <CheckBox x:Name=""ChkLaunchFinal"" Style=""{StaticResource TogglePillCheck}"" Content=""关闭安装向导并立即启动 Subwake""/>
            </StackPanel>
          </Grid>

          <!-- FOOTER BAR -->
          <Border Grid.Row=""2"" Background=""#101219"" BorderBrush=""#18FFFFFF"" BorderThickness=""0,1,0,0"" Padding=""34,0"">
            <Grid>
              <TextBlock x:Name=""TxtFooterHint"" Text=""请先完成总控自定义命名"" FontSize=""12"" Foreground=""#767E94"" VerticalAlignment=""Center"" HorizontalAlignment=""Left"" MaxWidth=""270"" TextTrimming=""CharacterEllipsis""/>
              <StackPanel Orientation=""Horizontal"" HorizontalAlignment=""Right"" VerticalAlignment=""Center"">
                <Button x:Name=""BtnCancel"" Style=""{StaticResource GhostBtn}"" Content=""取消"" Margin=""0,0,10,0""/>
                <Button x:Name=""BtnPrimary"" Style=""{StaticResource PrimaryBtn}"" Content=""开始安装""/>
              </StackPanel>
            </Grid>
          </Border>
        </Grid>
      </Grid>
    </Border>
  </Grid>
</Window>";
    }
}
