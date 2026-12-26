using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32;
using WinForms = System.Windows.Forms;

internal sealed class InstallOptions
{
    public string CoordinatorName;
    public string Language;
    public string InstallDir;
    public string DataDir;
    public bool CreateDesktopShortcut;
    public bool CreateStartMenuShortcut;
    public bool LaunchAtStartup;
    public bool LaunchAfterInstall;
    public bool Silent;
    // A silent install cannot grant permission. In-place upgrades may retain
    // an existing, versioned decision for this exact installation and data root.
    public long CodexConsentAt;
    public string PreviousDataDir;
    public bool DataExplicit, NameExplicit, LanguageExplicit, StartupExplicit, DesktopExplicit, StartMenuExplicit;
    public string ExternalPayloadPath;
    public string LogFilePath;
    public string PreviewSnapshotDir;
    public int UpdateDesktopPid;
    public string UpdateVersion;
    public string UpdateReadyPath;
}

internal static class SubwakeSetupProgram
{
    internal const string AppName = "Subwake";
    internal static readonly string AppVersion =
        ((AssemblyInformationalVersionAttribute)Attribute.GetCustomAttribute(
            typeof(SubwakeSetupProgram).Assembly, typeof(AssemblyInformationalVersionAttribute))).InformationalVersion;
    internal const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Subwake";
    internal const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    internal static readonly string Publisher =
        ((AssemblyCompanyAttribute)Attribute.GetCustomAttribute(
            typeof(SubwakeSetupProgram).Assembly, typeof(AssemblyCompanyAttribute))).Company;

    [STAThread]
    private static int Main(string[] args)
    {
        SubwakeI18n.SetLanguage(SubwakeI18n.DetectSystemLanguage());

        InstallOptions cli;
        string parseError;
        if (!TryParseArgs(args, out cli, out parseError))
        {
            WriteError(cli, parseError);
            if (cli == null || !cli.Silent)
            {
                MessageBox.Show(parseError, SubwakeI18n.T("WindowTitle"), MessageBoxButton.OK, MessageBoxImage.Error);
            }
            return 2;
        }

        SubwakeI18n.SetLanguage(cli.Language);
        cli.Language = SubwakeI18n.CurrentCode;

        if (cli.UpdateDesktopPid > 0)
        {
            return SubwakeUpdate.Apply(cli, delegate(int pct, string msg)
            {
                AppendLog(cli.LogFilePath, string.Format("[{0,3}%] {1}", pct, msg));
            });
        }

        if (cli.Silent)
        {
            string cleanedName;
            string nameErr;
            if (!ValidateCoordinatorName(cli.CoordinatorName, out cleanedName, out nameErr))
            {
                string msg = SubwakeI18n.F("ErrSilentNeedNameFmt", nameErr);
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
                WriteError(cli, SubwakeI18n.F("ErrInstallFailedLogFmt", ex.Message));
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
        string current = System.IO.Path.Combine(local, "Subwake", "backend-v1");
        string legacy = System.IO.Path.Combine(local, "CodeY", "backend-v1");
        foreach (string dir in new[] { current, legacy })
        {
            if (File.Exists(System.IO.Path.Combine(dir, "subwake.sqlite3")) || File.Exists(System.IO.Path.Combine(dir, "codey.sqlite3")))
            {
                detectedLegacyData = true;
                return dir;
            }
        }
        detectedLegacyData = false;
        return current;
    }

    private static string RegisteredLocation()
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallRegKey))
                return key == null ? null : key.GetValue("InstallLocation") as string;
        }
        catch (Exception) { return null; }
    }

    private static Dictionary<string, object> ReadSmallConfig(string file)
    {
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists || info.Length > 1024 * 1024) return null;
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(file, Encoding.UTF8));
        }
        catch (Exception) { return null; }
    }

    private static string ConfigValue(Dictionary<string, object> config, string key)
    {
        object value;
        return config != null && config.TryGetValue(key, out value) ? value as string : null;
    }

    private static long ConfiguredAt(Dictionary<string, object> config)
    {
        object raw;
        long value;
        return config != null && config.TryGetValue("configured_at", out raw)
            && long.TryParse(Convert.ToString(raw), out value) ? value : 0;
    }

    internal const string CodexConsentVersion = "codex-compat-v1";

    private static long ReadCodexConsent(Dictionary<string, object> config, string root)
    {
        object stamp;
        if (ConfigValue(config, "codex_consent") != CodexConsentVersion ||
            !SameFolder(ConfigValue(config, "install_dir"), root) ||
            !config.TryGetValue("codex_consent_at", out stamp) ||
            !(stamp is long || stamp is int)) return 0;
        long at = Convert.ToInt64(stamp);
        return at > 0 && at <= ConfiguredAt(config) && at <= CurrentUnixMilliseconds() ? at : 0;
    }

    private static string SavedName(Dictionary<string, object> config)
    {
        string name, error;
        return ValidateCoordinatorName(ConfigValue(config, "coordinator_name") ?? ConfigValue(config, "name"),
            out name, out error) ? name : null;
    }

    internal static bool SameFolder(string first, string second)
    {
        if (string.IsNullOrWhiteSpace(first) || string.IsNullOrWhiteSpace(second)) return false;
        try
        {
            return string.Equals(SubwakeUninstallFiles.Normalize(first), SubwakeUninstallFiles.Normalize(second),
                StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception) { return false; }
    }

    internal static bool HasDatabase(string folder)
    {
        return !string.IsNullOrWhiteSpace(folder) && (File.Exists(Path.Combine(folder, "subwake.sqlite3"))
            || File.Exists(Path.Combine(folder, "codey.sqlite3")));
    }

    // Only read metadata. Detection must never create a new database or launch a process.
    internal static InstallOptions ReadInstallation(string location)
    {
        if (string.IsNullOrWhiteSpace(location) || !Path.IsPathRooted(location)) return null;
        try
        {
            string root = SubwakeUninstallFiles.Normalize(location);
            var config = ReadSmallConfig(Path.Combine(root, "install-config.json"));
            if (ConfigValue(config, "app") != AppName) return null;
            string data = ConfigValue(config, "data_dir");
            if (string.IsNullOrWhiteSpace(data) || !Path.IsPathRooted(data)) return null;
            data = SubwakeUninstallFiles.Normalize(data);
            if (SameFolder(data, Path.GetPathRoot(data)) || SameFolder(root, Path.GetPathRoot(root))) return null;
            var profile = ReadSmallConfig(Path.Combine(data, "coordinator-profile.json"));
            string name = SavedName(config);
            if (name == null || ConfiguredAt(profile) >= ConfiguredAt(config))
                name = SavedName(profile) ?? name;
            string language;
            if (!SubwakeI18n.TryNormalizeLanguage(ConfigValue(config, "language"), out language)) language = null;
            bool startup = false;
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunRegKey))
            {
                string command = run == null ? null : run.GetValue(AppName) as string;
                startup = SubwakeUninstallFiles.OwnsStartup(command, root);
            }
            return new InstallOptions
            {
                InstallDir = root,
                CodexConsentAt = ReadCodexConsent(config, root),
                DataDir = data,
                CoordinatorName = name,
                Language = language,
                LaunchAtStartup = startup,
                CreateDesktopShortcut = File.Exists(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Subwake.lnk")),
                CreateStartMenuShortcut = File.Exists(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Subwake", "Subwake.lnk"))
            };
        }
        catch (Exception) { return null; }
    }

    internal static void ApplyInstallation(InstallOptions options, InstallOptions saved)
    {
        options.InstallDir = saved.InstallDir;
        options.PreviousDataDir = saved.DataDir;
        if (!options.DataExplicit) options.DataDir = saved.DataDir;
        options.CodexConsentAt = SameFolder(options.DataDir, saved.DataDir) ? saved.CodexConsentAt : 0;
        if (!options.NameExplicit && !string.IsNullOrWhiteSpace(saved.CoordinatorName))
            options.CoordinatorName = saved.CoordinatorName;
        if (!options.LanguageExplicit && !string.IsNullOrWhiteSpace(saved.Language))
            options.Language = saved.Language;
        if (!options.StartupExplicit) options.LaunchAtStartup = saved.LaunchAtStartup;
        if (!options.DesktopExplicit) options.CreateDesktopShortcut = saved.CreateDesktopShortcut;
        if (!options.StartMenuExplicit) options.CreateStartMenuShortcut = saved.CreateStartMenuShortcut;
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
            error = SubwakeI18n.T("ErrNameEmpty");
            return false;
        }
        if (CountCodePoints(cleaned) > 32)
        {
            error = SubwakeI18n.T("ErrNameTooLong");
            return false;
        }
        for (int i = 0; i < cleaned.Length; i++)
        {
            char c = cleaned[i];
            if (c < 32 || c == 127 || char.IsControl(c))
            {
                error = SubwakeI18n.T("ErrNameControlChar");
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
            Language = SubwakeI18n.DetectSystemLanguage(),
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
        bool installExplicit = false;
        if (args == null) args = new string[0];

        // Pre-scan explicit --lang so parse errors also match the requested locale.
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i] ?? "";
            string lower = a.ToLowerInvariant();
            string langCandidate = null;
            if ((lower == "--lang" || lower == "--language") && i + 1 < args.Length)
            {
                langCandidate = args[i + 1];
            }
            else if (lower.StartsWith("--lang="))
            {
                langCandidate = a.Substring("--lang=".Length);
            }
            else if (lower.StartsWith("--language="))
            {
                langCandidate = a.Substring("--language=".Length);
            }
            string normalized;
            if (langCandidate != null && SubwakeI18n.TryNormalizeLanguage(langCandidate, out normalized))
            {
                SubwakeI18n.SetLanguage(normalized);
                opts.Language = normalized;
            }
        }

        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i] ?? "";
            string lower = a.ToLowerInvariant();
            if (lower == "--silent" || lower == "/s" || lower == "-s")
            {
                opts.Silent = true;
            }
            else if (lower == "--apply-update")
            {
                if (i + 1 >= args.Length || !int.TryParse(args[++i], out opts.UpdateDesktopPid)
                    || opts.UpdateDesktopPid <= 0)
                {
                    error = SubwakeI18n.T("ErrArgMissingPid");
                    return false;
                }
            }
            else if (lower == "--update-version" || lower == "--update-ready")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", a); return false; }
                if (lower == "--update-version") opts.UpdateVersion = args[++i];
                else opts.UpdateReadyPath = args[++i];
            }
            else if (lower == "--lang" || lower == "--language")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", a); return false; }
                string rawLang = args[++i];
                string normalized;
                if (!SubwakeI18n.TryNormalizeLanguage(rawLang, out normalized))
                {
                    error = SubwakeI18n.F("ErrArgInvalidLangFmt", rawLang);
                    return false;
                }
                opts.LanguageExplicit = true;
                opts.Language = normalized;
                SubwakeI18n.SetLanguage(normalized);
            }
            else if (lower.StartsWith("--lang=") || lower.StartsWith("--language="))
            {
                string rawLang = lower.StartsWith("--lang=")
                    ? a.Substring("--lang=".Length)
                    : a.Substring("--language=".Length);
                string normalized;
                if (!SubwakeI18n.TryNormalizeLanguage(rawLang, out normalized))
                {
                    error = SubwakeI18n.F("ErrArgInvalidLangFmt", rawLang);
                    return false;
                }
                opts.LanguageExplicit = true;
                opts.Language = normalized;
                SubwakeI18n.SetLanguage(normalized);
            }
            else if (lower == "--no-shortcuts")
            {
                opts.DesktopExplicit = true;
                opts.CreateDesktopShortcut = false;
                opts.StartMenuExplicit = true;
                opts.CreateStartMenuShortcut = false;
            }
            else if (lower == "--no-desktop-shortcut")
            {
                opts.DesktopExplicit = true;
                opts.CreateDesktopShortcut = false;
            }
            else if (lower == "--no-startmenu-shortcut")
            {
                opts.StartMenuExplicit = true;
                opts.CreateStartMenuShortcut = false;
            }
            else if (lower == "--no-launch")
            {
                opts.LaunchAfterInstall = false;
            }
            else if (lower == "--autostart" || lower == "--no-autostart")
            {
                opts.StartupExplicit = true;
                opts.LaunchAtStartup = lower == "--autostart";
            }
            else if (lower == "--coordinator-name" || lower == "--name")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--coordinator-name"); return false; }
                opts.NameExplicit = true;
                opts.CoordinatorName = args[++i];
            }
            else if (lower.StartsWith("--coordinator-name="))
            {
                opts.NameExplicit = true;
                opts.CoordinatorName = a.Substring("--coordinator-name=".Length);
            }
            else if (lower == "--install-dir" || lower == "--dir")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--install-dir"); return false; }
                installExplicit = true;
                opts.InstallDir = args[++i];
            }
            else if (lower.StartsWith("--install-dir="))
            {
                installExplicit = true;
                opts.InstallDir = a.Substring("--install-dir=".Length);
            }
            else if (lower == "--data-dir")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--data-dir"); return false; }
                opts.DataExplicit = true;
                opts.DataDir = args[++i];
            }
            else if (lower.StartsWith("--data-dir="))
            {
                opts.DataExplicit = true;
                opts.DataDir = a.Substring("--data-dir=".Length);
            }
            else if (lower == "--payload")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--payload"); return false; }
                opts.ExternalPayloadPath = args[++i];
            }
            else if (lower.StartsWith("--payload="))
            {
                opts.ExternalPayloadPath = a.Substring("--payload=".Length);
            }
            else if (lower == "--log")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--log"); return false; }
                opts.LogFilePath = args[++i];
            }
            else if (lower.StartsWith("--log="))
            {
                opts.LogFilePath = a.Substring("--log=".Length);
            }
            else if (lower == "--preview-snapshots")
            {
                if (i + 1 >= args.Length) { error = SubwakeI18n.F("ErrArgMissingValFmt", "--preview-snapshots"); return false; }
                opts.PreviewSnapshotDir = args[++i];
            }
            else if (lower.StartsWith("--preview-snapshots="))
            {
                opts.PreviewSnapshotDir = a.Substring("--preview-snapshots=".Length);
            }
            else
            {
                error = SubwakeI18n.F("ErrArgUnknownFmt", a);
                return false;
            }
        }
        // The signed updater owns its own metadata and rollback path.
        if (opts.UpdateDesktopPid == 0 && string.IsNullOrEmpty(opts.PreviewSnapshotDir))
        {
            InstallOptions saved = installExplicit ? null : ReadInstallation(RegisteredLocation());
            saved = saved ?? ReadInstallation(opts.InstallDir);
            if (saved != null) ApplyInstallation(opts, saved);
            else if (unusedLegacy) opts.PreviousDataDir = DefaultDataDir(out unusedLegacy);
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

        if (!string.IsNullOrWhiteSpace(opts.Language))
        {
            SubwakeI18n.SetLanguage(opts.Language);
        }
        opts.Language = SubwakeI18n.CurrentCode;

        string cleanedName;
        string nameErr;
        if (!SubwakeSetupProgram.ValidateCoordinatorName(opts.CoordinatorName, out cleanedName, out nameErr))
        {
            throw new InvalidOperationException(nameErr);
        }
        opts.CoordinatorName = cleanedName;

        if (string.IsNullOrWhiteSpace(opts.InstallDir))
        {
            throw new InvalidOperationException(SubwakeI18n.T("ErrInstallDirEmpty"));
        }
        if (string.IsNullOrWhiteSpace(opts.DataDir))
        {
            throw new InvalidOperationException(SubwakeI18n.T("ErrDataDirEmpty"));
        }

        string installDir = System.IO.Path.GetFullPath(opts.InstallDir.Trim());
        string dataDir = System.IO.Path.GetFullPath(opts.DataDir.Trim());
        opts.InstallDir = installDir;
        opts.DataDir = dataDir;

        progress(4, SubwakeI18n.T("StagePrepareEnv"));
        bool newData = !Directory.Exists(dataDir);
        SubwakeStorage.PrepareRoot(installDir, false);
        SubwakeStorage.PrepareRoot(dataDir, true);
        if (newData) SubwakeStorage.WriteText(Path.Combine(dataDir, ".subwake-owned-data"), SubwakeUninstallFiles.Normalize(dataDir));
        StopProcessesInInstallDir(installDir, dataDir, progress);

        long totalExtractedBytes;
        progress(8, SubwakeI18n.T("StageReadPayload"));
        using (Stream zip = string.IsNullOrEmpty(opts.ExternalPayloadPath)
            ? OpenEmbeddedPayload() : File.OpenRead(opts.ExternalPayloadPath))
        {
            totalExtractedBytes = ExtractZipSafely(zip, installDir, progress);
        }

        progress(90, SubwakeI18n.F("StageWriteConfigFmt", cleanedName));
        long configuredAt = SubwakeSetupProgram.CurrentUnixMilliseconds();
        WriteInstallAndCoordinatorConfigs(installDir, dataDir, cleanedName, opts.Language, configuredAt,
            SubwakeSetupProgram.SameFolder(opts.PreviousDataDir, dataDir) || !opts.Silent ? opts.CodexConsentAt : 0);
        TrySyncRunningBackendProfile(dataDir, cleanedName);

        progress(96, SubwakeI18n.T("StageCreateShortcuts"));
        CreateShortcuts(opts, installDir, cleanedName,
            Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            Environment.GetFolderPath(Environment.SpecialFolder.Programs));
        ApplyStartupPreference(opts, installDir, Registry.CurrentUser);
        RegisterWindowsUninstaller(Registry.CurrentUser, installDir, cleanedName, totalExtractedBytes);
        progress(100, SubwakeI18n.T("StageComplete"));
    }

    // The certificate table is outside CLR resources. Signing or timestamping the
    // finished installer cannot shift the payload, and we need no temporary ZIP.
    internal static Stream OpenEmbeddedPayload()
    {
        Stream zip = typeof(InstallEngine).Assembly.GetManifestResourceStream("Subwake.Payload.zip");
        if (zip == null) throw new InvalidDataException(SubwakeI18n.T("ErrPayloadTruncated"));
        return zip;
    }

    internal static long ExtractZipSafely(Stream zip, string installDir, Action<int, string> progress)
    {
        using (SubwakePinnedPath root = SubwakePinnedPath.Open(installDir, false))
        {
            string stage = Path.Combine(installDir, ".subwake-install-" + Guid.NewGuid().ToString("N"));
            string incoming = Path.Combine(stage, "incoming"), previous = Path.Combine(stage, "previous");
            SubwakeStorage.PrepareRoot(stage, false);
            var installed = new List<string>();
            var saved = new List<string>();
            bool retain = false;
            try
            {
                Directory.CreateDirectory(incoming);
                Directory.CreateDirectory(previous);
                long bytes = ExpandZip(zip, incoming, progress);
                var files = new List<string>();
                foreach (string file in Directory.EnumerateFiles(incoming, "*", SearchOption.AllDirectories))
                {
                    string name = file.Substring(incoming.Length + 1);
                    string target = Path.Combine(installDir, name);
                    SubwakeStorage.CheckPath(target);
                    if (Directory.Exists(target)) throw new IOException("Installation file would replace a directory: " + target);
                    files.Add(name);
                }
                foreach (string dir in Directory.EnumerateDirectories(incoming, "*", SearchOption.AllDirectories))
                    using (SubwakePinnedPath.Open(Path.Combine(installDir, dir.Substring(incoming.Length + 1)), true)) {}
                foreach (string name in files)
                {
                    string target = Path.Combine(installDir, name);
                    using (SubwakePinnedPath pin = SubwakePinnedPath.Open(Path.GetDirectoryName(target), false))
                    {
                        SubwakeStorage.CheckPath(target);
                        if (File.Exists(target))
                        {
                            string copy = Path.Combine(previous, name);
                            Directory.CreateDirectory(Path.GetDirectoryName(copy));
                            SubwakeUpdate.Move(target, copy, directory: false);
                            saved.Add(name);
                        }
                        SubwakeUpdate.Move(Path.Combine(incoming, name), target, directory: false);
                        installed.Add(name);
                    }
                }
                return bytes;
            }
            catch
            {
                try
                {
                    for (int i=installed.Count-1; i>=0; i--) {
                        string path = Path.Combine(installDir, installed[i]);
                        using (SubwakePinnedPath.Open(Path.GetDirectoryName(path), false)) File.Delete(path);
                    }
                    for (int i=saved.Count-1; i>=0; i--) {
                        string path = Path.Combine(installDir, saved[i]);
                        using (SubwakePinnedPath.Open(Path.GetDirectoryName(path), false))
                            SubwakeUpdate.Move(Path.Combine(previous, saved[i]), path, directory: false);
                    }
                }
                catch (Exception ex) { retain = true; throw new IOException("Installation rollback backup: " + previous, ex); }
                throw;
            }
            finally { if (!retain) SubwakeUninstallFiles.RemoveDataTree(stage); }
        }
    }

    // The updater already owns a staging directory and a component rollback
    // transaction. Nesting the full installer transaction here adds another
    // 59 characters to every path, including the temporary atomic writes.
    internal static long ExtractUpdatePayload(Stream zip, string incoming, Action<int, string> progress)
    {
        using (SubwakePinnedPath pin = SubwakePinnedPath.Open(incoming, false))
        {
            if (Directory.GetFileSystemEntries(incoming).Length != 0)
                throw new IOException("Update staging directory is not empty.");
            return ExpandZip(zip, incoming, progress);
        }
    }

    private static long ExpandZip(Stream zip, string installDir, Action<int, string> progress)
    {
        string normalizedRoot = System.IO.Path.GetFullPath(installDir);
        if (!normalizedRoot.EndsWith(System.IO.Path.DirectorySeparatorChar.ToString()))
        {
            normalizedRoot += System.IO.Path.DirectorySeparatorChar;
        }

        SubwakeStorage.CheckPath(installDir);
        long totalBytes = 0;
        using (ZipArchive archive = new ZipArchive(zip, ZipArchiveMode.Read, true))
        {
            int totalEntries = Math.Max(1, archive.Entries.Count);
            int index = 0;
            foreach (ZipArchiveEntry entry in archive.Entries)
            {
                index++;
                string relative = entry.FullName.Replace('/', System.IO.Path.DirectorySeparatorChar);
                if (Path.IsPathRooted(relative)) throw new InvalidDataException("Absolute installation member name.");
                if (relative.Length == 0) continue;

                string destPath = System.IO.Path.GetFullPath(System.IO.Path.Combine(normalizedRoot, relative));
                if (!destPath.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException(SubwakeI18n.F("ErrZipPathTraversalFmt", entry.FullName));
                }

                if (relative.Contains(":") || Array.IndexOf(relative.Split(Path.DirectorySeparatorChar), "..") >= 0)
                    throw new InvalidDataException("Invalid installation member name.");
                SubwakeStorage.CheckPath(destPath);
                if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\") || string.IsNullOrEmpty(entry.Name))
                {
                    Directory.CreateDirectory(destPath);
                }
                else
                {
                    string parent = System.IO.Path.GetDirectoryName(destPath);
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    using (Stream src = entry.Open())
                        SubwakeStorage.WriteFile(destPath, delegate(Stream dst) { src.CopyTo(dst); });
                    totalBytes += entry.Length;
                }

                if (index == totalEntries || index % 6 == 0)
                {
                    int pct = 20 + (int)((index * 68L) / totalEntries);
                    string stageText = pct < 55
                        ? SubwakeI18n.T("StageExtractRuntime")
                        : SubwakeI18n.T("StageConfigureCore");
                    progress(Math.Min(88, pct), stageText);
                }
            }
        }
        return totalBytes;
    }

    private static void WriteInstallAndCoordinatorConfigs(
        string installDir,
        string dataDir,
        string coordinatorName,
        string languageCode,
        long configuredAt,
        long codexConsentAt)
    {
        var serializer = new JavaScriptSerializer();

        var installConfig = new Dictionary<string, object>
        {
            { "app", SubwakeSetupProgram.AppName },
            { "version", SubwakeSetupProgram.AppVersion },
            { "language", languageCode },
            { "coordinator_name", coordinatorName },
            { "name", coordinatorName },
            { "configured_at", configuredAt },
            { "install_dir", installDir },
            { "data_dir", dataDir }
        };
        if (codexConsentAt > 0 && codexConsentAt <= configuredAt)
        {
            installConfig["codex_consent"] = SubwakeSetupProgram.CodexConsentVersion;
            installConfig["codex_consent_at"] = codexConsentAt;
        }
        SubwakeStorage.WriteText(Path.Combine(installDir, "install-config.json"), serializer.Serialize(installConfig));

        var coordinatorProfile = new Dictionary<string, object>
        {
            { "name", coordinatorName },
            { "coordinator_name", coordinatorName },
            { "configured_at", configuredAt },
            { "source", "installer" }
        };
        SubwakeStorage.WriteText(Path.Combine(dataDir, "coordinator-profile.json"), serializer.Serialize(coordinatorProfile));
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
                        progress(5, SubwakeI18n.T("StageStopOld"));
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
        foreach (string procName in new[] { "SubwakeApp", "Subwake", "subwake-backend" })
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

    private static void CreateShortcuts(InstallOptions opts, string installDir, string coordinatorName,
        string desktop, string startMenu)
    {
        string launcherExe = System.IO.Path.Combine(installDir, "Subwake.exe");
        string uninstallerExe = System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe");
        string desc = SubwakeI18n.F("ShortcutDescFmt", coordinatorName);

        if (opts.CreateDesktopShortcut && Path.IsPathRooted(desktop))
        {
            SubwakeShortcut.Create(
                System.IO.Path.Combine(desktop, "Subwake.lnk"),
                launcherExe,
                installDir,
                SubwakeShortcut.AppId,
                desc);
        }

        if (opts.CreateStartMenuShortcut && Path.IsPathRooted(startMenu))
        {
            string folder = System.IO.Path.Combine(startMenu, "Subwake");
            Directory.CreateDirectory(folder);
            SubwakeShortcut.Create(
                System.IO.Path.Combine(folder, "Subwake.lnk"),
                launcherExe,
                installDir,
                SubwakeShortcut.AppId,
                desc);
            if (File.Exists(uninstallerExe))
            {
                SubwakeShortcut.Create(
                    System.IO.Path.Combine(folder, SubwakeI18n.T("UninstallShortcutName")),
                    uninstallerExe,
                    installDir,
                    null,
                    SubwakeI18n.T("UninstallShortcutDesc"));
            }
        }
    }

    private static void ApplyStartupPreference(InstallOptions opts, string installDir, RegistryKey user)
    {
        using (RegistryKey key = user.CreateSubKey(SubwakeSetupProgram.RunRegKey))
        {
            if (key == null) return;
            object current = key.GetValue("Subwake");
            bool owned = SubwakeUninstallFiles.OwnsStartup(current as string, installDir);
            if (opts.LaunchAtStartup && (current == null || owned || opts.StartupExplicit))
            {
                key.SetValue("Subwake", "\"" + System.IO.Path.Combine(installDir, "Subwake.exe") + "\"", RegistryValueKind.String);
            }
            else if (!opts.LaunchAtStartup && owned)
            {
                key.DeleteValue("Subwake", false);
            }
        }
    }

    private static void RegisterWindowsUninstaller(RegistryKey user, string installDir, string coordinatorName, long extractedBytes)
    {
        string launcherExe = System.IO.Path.Combine(installDir, "Subwake.exe");
        string uninstallerExe = System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe");
        using (RegistryKey key = user.CreateSubKey(SubwakeSetupProgram.UninstallRegKey))
        {
            if (key == null) return;
            key.SetValue("DisplayName", SubwakeSetupProgram.AppName, RegistryValueKind.String);
            key.SetValue("DisplayVersion", SubwakeSetupProgram.AppVersion, RegistryValueKind.String);
            key.SetValue("Publisher", SubwakeSetupProgram.Publisher, RegistryValueKind.String);
            key.SetValue("InstallLocation", installDir, RegistryValueKind.String);
            key.SetValue("DisplayIcon", launcherExe + ",0", RegistryValueKind.String);
            key.SetValue("UninstallString", "\"" + uninstallerExe + "\"", RegistryValueKind.String);
            key.SetValue("QuietUninstallString", "\"" + uninstallerExe + "\" --silent", RegistryValueKind.String);
            key.SetValue("EstimatedSize", (int)Math.Max(1024, extractedBytes / 1024), RegistryValueKind.DWord);
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            key.SetValue("Comments", SubwakeI18n.F("RegCommentFmt", coordinatorName), RegistryValueKind.String);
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
    private const double CompactHeight = 456;
    private const double ExpandedHeight = 640;

    private const string SubwakeMarkPathData =
        "M457.48 523.56C456.81 522.68 454.79 520.11 453.46 518.3C452.14 516.49 450.84 514.62 449.56 512.69C448.28 510.76 447.02 508.78 445.79 506.73C444.55 504.69 443.34 502.59 442.16 500.43C440.98 498.28 439.82 496.06 438.7 493.8C437.58 491.54 436.49 489.22 435.43 486.85C434.38 484.48 433.36 482.06 432.38 479.6C431.39 477.13 430.45 474.61 429.55 472.05C428.64 469.49 427.78 466.88 426.96 464.23C426.15 461.57 425.37 458.87 424.64 456.13C423.92 453.39 423.24 450.6 422.61 447.78C421.98 444.95 421.4 442.08 420.87 439.17C420.35 436.27 419.87 433.32 419.45 430.33C419.04 427.34 418.67 424.32 418.37 421.26C418.07 418.2 417.83 415.1 417.65 411.96C417.47 408.83 417.35 405.66 417.3 402.45C417.25 399.25 417.26 396.01 417.35 392.74C417.43 389.47 417.58 386.16 417.81 382.83C418.04 379.49 418.34 376.12 418.72 372.73C419.1 369.34 419.55 365.91 420.09 362.46C420.63 359.01 421.25 355.53 421.96 352.02C422.66 348.52 423.45 344.99 424.34 341.44C425.22 337.89 426.19 334.32 427.26 330.73C428.32 327.14 429.48 323.53 430.75 319.91C432.01 316.29 433.36 312.65 434.83 309C436.29 305.36 437.86 301.7 439.54 298.04C441.21 294.38 442.99 290.71 444.89 287.04C446.78 283.38 448.79 279.71 450.91 276.05C453.03 272.4 455.27 268.74 457.63 265.1C459.99 261.47 462.46 257.84 465.06 254.24C467.66 250.64 470.38 247.06 473.22 243.51C476.07 239.97 479.04 236.44 482.13 232.96C485.23 229.49 488.45 226.04 491.8 222.65C495.15 219.26 498.63 215.91 502.23 212.62C505.84 209.34 509.57 206.11 513.43 202.95C517.29 199.79 521.28 196.7 525.39 193.69C529.51 190.68 533.75 187.74 538.11 184.91C542.48 182.07 546.97 179.32 551.58 176.67C556.18 174.03 560.92 171.48 565.76 169.05C570.6 166.63 575.57 164.3 580.64 162.12C585.71 159.93 590.9 157.86 596.18 155.94C601.46 154.02 606.86 152.22 612.34 150.59C617.82 148.95 623.41 147.45 629.07 146.13C634.74 144.8 643.45 143.22 646.32 142.64A29.28 29.28 0 0 0 650.36 85.9C646.95 84.91 636.81 81.75 629.9 79.95C623 78.14 615.99 76.52 608.91 75.09C601.84 73.66 594.67 72.41 587.46 71.37C580.24 70.32 572.95 69.47 565.61 68.82C558.28 68.18 550.88 67.73 543.46 67.49C536.03 67.25 528.55 67.21 521.07 67.38C513.58 67.56 506.05 67.94 498.53 68.54C491 69.13 483.45 69.94 475.92 70.96C468.38 71.99 460.84 73.22 453.32 74.67C445.81 76.12 438.3 77.79 430.83 79.67C423.36 81.55 415.91 83.65 408.52 85.95C401.13 88.26 393.77 90.79 386.48 93.52C379.19 96.25 371.95 99.2 364.79 102.35C357.63 105.5 350.54 108.87 343.54 112.43C336.54 116 329.62 119.77 322.81 123.74C316 127.71 309.27 131.89 302.68 136.25C296.08 140.61 289.58 145.18 283.22 149.92C276.87 154.66 270.62 159.6 264.53 164.71C258.43 169.82 252.46 175.12 246.66 180.58C240.85 186.05 235.18 191.69 229.68 197.49C224.19 203.28 218.84 209.25 213.67 215.36C208.51 221.48 203.51 227.75 198.7 234.16C193.88 240.57 189.24 247.13 184.8 253.81C180.36 260.49 176.11 267.32 172.06 274.25C168.01 281.18 164.15 288.25 160.5 295.41C156.86 302.57 153.41 309.86 150.19 317.22C146.96 324.59 143.95 332.06 141.16 339.6C138.37 347.15 135.79 354.79 133.44 362.49C131.1 370.18 128.97 377.96 127.08 385.78C125.19 393.61 123.53 401.5 122.1 409.42C120.68 417.34 119.48 425.32 118.52 433.31C117.57 441.3 116.85 449.34 116.37 457.37C115.89 465.41 115.64 473.47 115.64 481.52C115.64 489.57 115.88 497.64 116.36 505.68C116.84 513.71 117.56 521.75 118.52 529.75C119.49 537.74 120.69 545.72 122.13 553.65C123.58 561.58 125.26 569.47 127.18 577.3C129.11 585.13 131.27 592.91 133.67 600.61C136.06 608.31 138.7 615.95 141.56 623.49C144.43 631.04 147.53 638.51 150.86 645.87C154.19 653.22 157.75 660.5 161.53 667.64C165.31 674.79 169.33 681.84 173.55 688.74C177.78 695.64 182.23 702.44 186.89 709.07C191.54 715.7 199.05 725.29 201.49 728.53A163.97 163.97 0 1 0 457.48 523.56Z M566.52 500.44C567.19 501.32 569.21 503.89 570.54 505.7C571.86 507.51 573.16 509.38 574.44 511.31C575.72 513.24 576.98 515.22 578.21 517.27C579.45 519.31 580.66 521.41 581.84 523.57C583.02 525.72 584.18 527.94 585.3 530.2C586.42 532.46 587.51 534.78 588.57 537.15C589.62 539.52 590.64 541.94 591.62 544.4C592.61 546.87 593.55 549.39 594.45 551.95C595.36 554.51 596.22 557.12 597.04 559.77C597.85 562.43 598.63 565.13 599.36 567.87C600.08 570.61 600.76 573.4 601.39 576.22C602.02 579.05 602.6 581.92 603.13 584.83C603.65 587.73 604.13 590.68 604.55 593.67C604.96 596.66 605.33 599.68 605.63 602.74C605.93 605.8 606.17 608.9 606.35 612.04C606.53 615.17 606.65 618.34 606.7 621.55C606.75 624.75 606.74 627.99 606.65 631.26C606.57 634.53 606.42 637.84 606.19 641.17C605.96 644.51 605.66 647.88 605.28 651.27C604.9 654.66 604.45 658.09 603.91 661.54C603.37 664.99 602.75 668.47 602.04 671.98C601.34 675.48 600.55 679.01 599.66 682.56C598.78 686.11 597.81 689.68 596.74 693.27C595.68 696.86 594.52 700.47 593.25 704.09C591.99 707.71 590.64 711.35 589.17 715C587.71 718.64 586.14 722.3 584.46 725.96C582.79 729.62 581.01 733.29 579.11 736.96C577.22 740.62 575.21 744.29 573.09 747.95C570.97 751.6 568.73 755.26 566.37 758.9C564.01 762.53 561.54 766.16 558.94 769.76C556.34 773.36 553.62 776.94 550.78 780.49C547.93 784.03 544.96 787.56 541.87 791.04C538.77 794.51 535.55 797.96 532.2 801.35C528.85 804.74 525.37 808.09 521.77 811.38C518.16 814.66 514.43 817.89 510.57 821.05C506.71 824.21 502.72 827.3 498.61 830.31C494.49 833.32 490.25 836.26 485.89 839.09C481.52 841.93 477.03 844.68 472.42 847.33C467.82 849.97 463.08 852.52 458.24 854.95C453.4 857.37 448.43 859.7 443.36 861.88C438.29 864.07 433.1 866.14 427.82 868.06C422.54 869.98 417.14 871.78 411.66 873.41C406.18 875.05 400.59 876.55 394.93 877.87C389.26 879.2 380.55 880.78 377.68 881.36A29.28 29.28 0 0 0 373.64 938.1C377.05 939.09 387.19 942.25 394.1 944.05C401 945.86 408.01 947.48 415.09 948.91C422.16 950.34 429.33 951.59 436.54 952.63C443.76 953.68 451.05 954.53 458.39 955.18C465.72 955.82 473.12 956.27 480.54 956.51C487.97 956.75 495.45 956.79 502.93 956.62C510.42 956.44 517.95 956.06 525.47 955.46C533 954.87 540.55 954.06 548.08 953.04C555.62 952.01 563.16 950.78 570.68 949.33C578.19 947.88 585.7 946.21 593.17 944.33C600.64 942.45 608.09 940.35 615.48 938.05C622.87 935.74 630.23 933.21 637.52 930.48C644.81 927.75 652.05 924.8 659.21 921.65C666.37 918.5 673.46 915.13 680.46 911.57C687.46 908 694.38 904.23 701.19 900.26C708 896.29 714.73 892.11 721.32 887.75C727.92 883.39 734.42 878.82 740.78 874.08C747.13 869.34 753.38 864.4 759.47 859.29C765.57 854.18 771.54 848.88 777.34 843.42C783.15 837.95 788.82 832.31 794.32 826.51C799.81 820.72 805.16 814.75 810.33 808.64C815.49 802.52 820.49 796.25 825.3 789.84C830.12 783.43 834.76 776.87 839.2 770.19C843.64 763.51 847.89 756.68 851.94 749.75C855.99 742.82 859.85 735.75 863.5 728.59C867.14 721.43 870.59 714.14 873.81 706.78C877.04 699.41 880.05 691.94 882.84 684.4C885.63 676.85 888.21 669.21 890.56 661.51C892.9 653.82 895.03 646.04 896.92 638.22C898.81 630.39 900.47 622.5 901.9 614.58C903.32 606.66 904.52 598.68 905.48 590.69C906.43 582.7 907.15 574.66 907.63 566.63C908.11 558.59 908.36 550.53 908.36 542.48C908.36 534.43 908.12 526.36 907.64 518.32C907.16 510.29 906.44 502.25 905.48 494.25C904.51 486.26 903.31 478.28 901.87 470.35C900.42 462.42 898.74 454.53 896.82 446.7C894.89 438.87 892.73 431.09 890.33 423.39C887.94 415.69 885.3 408.05 882.44 400.51C879.57 392.96 876.47 385.49 873.14 378.13C869.81 370.78 866.25 363.5 862.47 356.36C858.69 349.21 854.67 342.16 850.45 335.26C846.22 328.36 841.77 321.56 837.11 314.93C832.46 308.3 824.95 298.71 822.51 295.47A163.97 163.97 0 1 0 566.52 500.44Z";

    private readonly InstallOptions _options;
    private Button _btnRestoreData;
    private bool _installing;
    private bool _advancedOpen;
    private bool _langMenuOpen;

    public Window Window { get; private set; }
    public bool InstallSucceeded { get; private set; }

    private Grid _shellGrid;
    private UIElement _pageWelcome;
    private UIElement _pageCodex;
    private CheckBox _chkCodex;
    private string _consentInstallDir;
    private string _consentDataDir;
    private Button _btnConsentInstall;
    private Button _btnConsentBack;
    private UIElement _pageInstalling;
    private UIElement _pageDone;

    // Top bar & language switcher controls
    private UIElement _langArea;
    private Button _btnLanguage;
    private TextBlock _txtLanguageLabel;
    private System.Windows.Shapes.Path _langChevron;
    private Grid _langOverlay;
    private Border _langBackdrop;
    private StackPanel _langMenuItems;
    private Button _btnMinimize;
    private Button _btnClose;

    // Welcome controls
    private TextBlock _txtWelcomeSubtitle;
    private Border _inputBoxBorder;
    private TextBox _txtCoordName;
    private TextBlock _txtPlaceholder;
    private TextBlock _txtInlineFeedback;
    private Button _btnInstall;
    private Button _btnToggleAdvanced;
    private TextBlock _txtAdvancedToggleLabel;
    private System.Windows.Shapes.Path _advancedChevron;
    private UIElement _advancedDrawer;
    private TextBlock _lblInstallDir;
    private TextBlock _txtInstallDir;
    private Button _btnBrowseInstall;
    private TextBlock _lblDataDir;
    private TextBlock _txtDataDir;
    private Button _btnBrowseData;
    private Border _badgeLegacyData;
    private TextBlock _txtBadgeLegacyData;
    private CheckBox _chkDesktop;
    private CheckBox _chkStartMenu;
    private CheckBox _chkStartup;

    // Installing controls
    private TextBlock _txtInstallingTitle;
    private TextBlock _txtInstallSubtitle;
    private TextBlock _txtProgressStage;
    private TextBlock _txtProgressPct;
    private Border _progressTrack;
    private Border _progressFill;

    // Done controls
    private TextBlock _txtDoneTitle;
    private TextBlock _txtDoneSubtitle;
    private Button _btnLaunchNow;
    private Button _btnFinishLater;

    public SetupWizardWindow(InstallOptions initialOptions)
    {
        _options = initialOptions;
        SubwakeI18n.SetLanguage(_options.Language);
        _options.Language = SubwakeI18n.CurrentCode;

        Window = (Window)XamlReader.Parse(BuildWindowXaml());
        BindControls();
        WireEvents();
        PopulateInitialValues();
        ApplyLocalization();
        ShowScreen(1);
        UpdateValidationState();
    }

    private void BindControls()
    {
        _shellGrid = (Grid)Window.FindName("ShellGrid");
        _pageWelcome = (UIElement)Window.FindName("PageWelcome");
        _pageCodex = (UIElement)Window.FindName("PageCodex");
        _chkCodex = (CheckBox)Window.FindName("ChkCodex");
        _btnConsentInstall = (Button)Window.FindName("BtnConsentInstall");
        _btnConsentBack = (Button)Window.FindName("BtnConsentBack");
        _pageInstalling = (UIElement)Window.FindName("PageInstalling");
        _pageDone = (UIElement)Window.FindName("PageDone");

        _langArea = (UIElement)Window.FindName("LangArea");
        _btnLanguage = (Button)Window.FindName("BtnLanguage");
        _txtLanguageLabel = (TextBlock)Window.FindName("TxtLanguageLabel");
        _langChevron = (System.Windows.Shapes.Path)Window.FindName("LangChevron");
        _langOverlay = (Grid)Window.FindName("LangOverlay");
        _langBackdrop = (Border)Window.FindName("LangBackdrop");
        _langMenuItems = (StackPanel)Window.FindName("LangMenuItems");
        _btnMinimize = (Button)Window.FindName("BtnMinimize");
        _btnClose = (Button)Window.FindName("BtnClose");

        _txtWelcomeSubtitle = (TextBlock)Window.FindName("TxtWelcomeSubtitle");
        _inputBoxBorder = (Border)Window.FindName("InputBoxBorder");
        _txtCoordName = (TextBox)Window.FindName("TxtCoordName");
        _txtPlaceholder = (TextBlock)Window.FindName("TxtPlaceholder");
        _txtInlineFeedback = (TextBlock)Window.FindName("TxtInlineFeedback");
        _btnInstall = (Button)Window.FindName("BtnInstall");
        _btnToggleAdvanced = (Button)Window.FindName("BtnToggleAdvanced");
        _txtAdvancedToggleLabel = (TextBlock)Window.FindName("TxtAdvancedToggleLabel");
        _advancedChevron = (System.Windows.Shapes.Path)Window.FindName("AdvancedChevron");
        _advancedDrawer = (UIElement)Window.FindName("AdvancedDrawer");
        _lblInstallDir = (TextBlock)Window.FindName("LblInstallDir");
        _txtInstallDir = (TextBlock)Window.FindName("TxtInstallDir");
        _btnBrowseInstall = (Button)Window.FindName("BtnBrowseInstall");
        _lblDataDir = (TextBlock)Window.FindName("LblDataDir");
        _txtDataDir = (TextBlock)Window.FindName("TxtDataDir");
        _btnBrowseData = (Button)Window.FindName("BtnBrowseData");
        _btnRestoreData = (Button)Window.FindName("BtnRestoreData");
        _badgeLegacyData = (Border)Window.FindName("BadgeLegacyData");
        _txtBadgeLegacyData = (TextBlock)Window.FindName("TxtBadgeLegacyData");
        _chkDesktop = (CheckBox)Window.FindName("ChkDesktop");
        _chkStartMenu = (CheckBox)Window.FindName("ChkStartMenu");
        _chkStartup = (CheckBox)Window.FindName("ChkStartup");

        _txtInstallingTitle = (TextBlock)Window.FindName("TxtInstallingTitle");
        _txtInstallSubtitle = (TextBlock)Window.FindName("TxtInstallSubtitle");
        _txtProgressStage = (TextBlock)Window.FindName("TxtProgressStage");
        _txtProgressPct = (TextBlock)Window.FindName("TxtProgressPct");
        _progressTrack = (Border)Window.FindName("ProgressTrack");
        _progressFill = (Border)Window.FindName("ProgressFill");

        _txtDoneTitle = (TextBlock)Window.FindName("TxtDoneTitle");
        _txtDoneSubtitle = (TextBlock)Window.FindName("TxtDoneSubtitle");
        _btnLaunchNow = (Button)Window.FindName("BtnLaunchNow");
        _btnFinishLater = (Button)Window.FindName("BtnFinishLater");
    }

    private void WireEvents()
    {
        _shellGrid.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
        {
            if (_langMenuOpen) return;
            if (e.LeftButton == MouseButtonState.Pressed && !_txtCoordName.IsMouseOver && !_btnLanguage.IsMouseOver)
            {
                try { Window.DragMove(); } catch { }
            }
        };

        _shellGrid.SizeChanged += delegate { ApplyRoundedClip(); };
        Window.Loaded += delegate
        {
            ApplyRoundedClip();
            _txtCoordName.Focus();
            Keyboard.Focus(_txtCoordName);
        };
        Window.PreviewKeyDown += delegate(object s, KeyEventArgs e)
        {
            if (e.Key == Key.Escape && _langMenuOpen)
            {
                SetLanguageMenuOpen(false);
                e.Handled = true;
            }
        };
        Window.Deactivated += delegate
        {
            if (_langMenuOpen) SetLanguageMenuOpen(false);
        };

        if (_btnLanguage != null) _btnLanguage.Click += delegate { SetLanguageMenuOpen(!_langMenuOpen); };
        if (_langBackdrop != null)
        {
            _langBackdrop.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
            {
                SetLanguageMenuOpen(false);
                e.Handled = true;
            };
        }

        if (_btnMinimize != null) _btnMinimize.Click += delegate { SetLanguageMenuOpen(false); Window.WindowState = WindowState.Minimized; };
        if (_btnClose != null) _btnClose.Click += delegate { TryClose(); };

        if (_btnBrowseInstall != null) _btnBrowseInstall.Click += delegate { PickInstallDirectory(); };
        if (_btnBrowseData != null) _btnBrowseData.Click += delegate { PickDataDirectory(); };
        _btnRestoreData.Click += delegate {
            _options.DataExplicit = false;
            _options.DataDir = _options.PreviousDataDir;
            UpdateDataLocation();
            UpdateValidationState();
        };

        _btnToggleAdvanced.Click += delegate { SetAdvancedOpen(!_advancedOpen); };
        _btnInstall.Click += OnInstallClick;
        _btnConsentBack.Click += delegate { ShowScreen(1); _btnInstall.Focus(); };
        _btnConsentInstall.Click += delegate { ConfirmAndInstall(); };

        _btnLaunchNow.Click += delegate
        {
            try { InstallEngine.LaunchInstalledApp(_options.InstallDir); }
            catch (Exception ex)
            {
                MessageBox.Show(SubwakeI18n.F("ErrLaunchFailedFmt", ex.Message), SubwakeSetupProgram.AppName, MessageBoxButton.OK, MessageBoxImage.Warning);
            }
            Window.Close();
        };
        _btnFinishLater.Click += delegate { Window.Close(); };

        _txtCoordName.TextChanged += delegate { UpdateValidationState(); };
        _txtCoordName.GotKeyboardFocus += delegate { UpdateValidationState(); };
        _txtCoordName.LostKeyboardFocus += delegate { UpdateValidationState(); };
        _txtCoordName.KeyDown += delegate(object s, KeyEventArgs e)
        {
            if (e.Key == Key.Enter && _btnInstall.IsEnabled && !_installing && !InstallSucceeded)
            {
                e.Handled = true;
                OnInstallClick(s, new RoutedEventArgs());
            }
        };

        Window.Closing += delegate(object s, System.ComponentModel.CancelEventArgs e)
        {
            if (_installing)
            {
                e.Cancel = true;
            }
        };
    }

    private void SetLanguageMenuOpen(bool open)
    {
        if (_installing) open = false;
        _langMenuOpen = open;
        if (_langOverlay != null)
        {
            _langOverlay.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        }
        if (_langChevron != null)
        {
            _langChevron.RenderTransform = new RotateTransform(open ? 180 : 0, 3.5, 2.25);
        }
        if (open)
        {
            BuildLanguageMenu();
        }
    }

    private void BuildLanguageMenu()
    {
        if (_langMenuItems == null) return;
        _langMenuItems.Children.Clear();
        Style itemStyle = (Style)Window.Resources["LangMenuItemBtn"];
        string current = SubwakeI18n.CurrentCode;
        InstallerLanguageOption[] langs = SubwakeI18n.Languages;

        for (int i = 0; i < langs.Length; i++)
        {
            InstallerLanguageOption lang = langs[i];
            bool selected = string.Equals(lang.Code, current, StringComparison.OrdinalIgnoreCase);

            var rowGrid = new Grid();
            rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var label = new TextBlock
            {
                Text = lang.NativeName,
                FontFamily = new FontFamily(lang.FontFamily),
                FontSize = 12.2,
                FontWeight = selected ? FontWeights.SemiBold : FontWeights.Normal,
                Foreground = BrushFromHex(selected ? "#0F172A" : "#334155"),
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(label, 0);
            rowGrid.Children.Add(label);

            if (selected)
            {
                var check = new System.Windows.Shapes.Path
                {
                    Data = Geometry.Parse("M1,4.8 L3.6,7.4 L8.8,1.8"),
                    Stroke = BrushFromHex("#111318"),
                    StrokeThickness = 1.65,
                    StrokeStartLineCap = PenLineCap.Round,
                    StrokeEndLineCap = PenLineCap.Round,
                    StrokeLineJoin = PenLineJoin.Round,
                    Width = 10,
                    Height = 9,
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(8, 0, 0, 0)
                };
                Grid.SetColumn(check, 1);
                rowGrid.Children.Add(check);
            }

            var btn = new Button
            {
                Style = itemStyle,
                Content = rowGrid,
                Tag = lang.Code,
                Background = selected ? BrushFromHex("#F1F5F9") : Brushes.Transparent
            };
            string codeCopy = lang.Code;
            btn.Click += delegate
            {
                SelectLanguage(codeCopy);
            };
            _langMenuItems.Children.Add(btn);
        }
    }

    private void SelectLanguage(string code)
    {
        SubwakeI18n.SetLanguage(code);
        _options.Language = SubwakeI18n.CurrentCode;
        _options.LanguageExplicit = true;
        SetLanguageMenuOpen(false);
        ApplyLocalization();
    }

    private void ApplyLocalization()
    {
        InstallerLanguageOption lang = SubwakeI18n.CurrentLanguage;
        Window.Title = SubwakeI18n.T("WindowTitle");
        Window.FontFamily = new FontFamily(lang.FontFamily);

        if (_txtLanguageLabel != null) _txtLanguageLabel.Text = lang.NativeName;
        if (_btnLanguage != null) _btnLanguage.ToolTip = SubwakeI18n.T("TooltipLanguage");
        if (_btnMinimize != null) _btnMinimize.ToolTip = SubwakeI18n.T("TooltipMinimize");
        if (_btnClose != null) _btnClose.ToolTip = SubwakeI18n.T("TooltipClose");

        _txtWelcomeSubtitle.Text = SubwakeI18n.T("WelcomeSubtitle");
        _txtPlaceholder.Text = SubwakeI18n.T("NamePlaceholder");
        _btnInstall.Content = SubwakeI18n.T("BtnNext");
        _btnConsentInstall.Content = SubwakeI18n.T("BtnInstall");
        _btnConsentBack.Content = SubwakeI18n.T("BtnBack");
        _chkCodex.Content = SubwakeI18n.T("CodexAllow");
        foreach (string part in new string[] { "CodexTitle", "CodexDetail", "CodexChoice" })
            ((TextBlock)Window.FindName("Txt" + part)).Text = SubwakeI18n.T(part);
        _txtAdvancedToggleLabel.Text = _advancedOpen
            ? SubwakeI18n.T("ToggleAdvancedClose")
            : SubwakeI18n.T("ToggleAdvancedOpen");

        _lblInstallDir.Text = SubwakeI18n.T("LabelInstallDir");
        _lblDataDir.Text = SubwakeI18n.T("LabelDataDir");
        _txtBadgeLegacyData.Text = SubwakeI18n.T("BadgeKeepData");
        _btnBrowseInstall.Content = SubwakeI18n.T("BtnChange");
        _btnBrowseData.Content = SubwakeI18n.T("BtnChange");
        _btnRestoreData.Content = SubwakeI18n.T("RestoreDataPath");
        _chkDesktop.Content = SubwakeI18n.T("ChkDesktop");
        _chkStartMenu.Content = SubwakeI18n.T("ChkStartMenu");
        _chkStartup.Content = SubwakeI18n.T("ChkStartup");

        _txtInstallingTitle.Text = SubwakeI18n.T("InstallingTitle");
        string coordName = string.IsNullOrWhiteSpace(_options.CoordinatorName)
            ? (_txtCoordName.Text ?? "").Trim()
            : _options.CoordinatorName;
        _txtInstallSubtitle.Text = string.IsNullOrEmpty(coordName)
            ? SubwakeI18n.T("InstallingSubtitleDefault")
            : SubwakeI18n.F("InstallingSubtitleFmt", coordName);
        if (!_installing)
        {
            _txtProgressStage.Text = SubwakeI18n.T("StagePrepare");
        }

        _txtDoneTitle.Text = SubwakeI18n.T("DoneTitle");
        _txtDoneSubtitle.Text = string.IsNullOrEmpty(coordName)
            ? SubwakeI18n.T("DoneSubtitleDefault")
            : SubwakeI18n.F("DoneSubtitleFmt", coordName);
        _btnLaunchNow.Content = SubwakeI18n.T("BtnLaunchNow");
        _btnFinishLater.Content = SubwakeI18n.T("BtnFinishLater");

        UpdateValidationState();
        BuildLanguageMenu();
    }

    private void ApplyRoundedClip()
    {
        if (_shellGrid != null && _shellGrid.ActualWidth > 0 && _shellGrid.ActualHeight > 0)
        {
            _shellGrid.Clip = new RectangleGeometry(
                new Rect(0, 0, _shellGrid.ActualWidth, _shellGrid.ActualHeight),
                17.5,
                17.5);
        }
    }

    private void SetAdvancedOpen(bool open)
    {
        _advancedOpen = open;
        _advancedDrawer.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        _txtAdvancedToggleLabel.Text = open
            ? SubwakeI18n.T("ToggleAdvancedClose")
            : SubwakeI18n.T("ToggleAdvancedOpen");
        if (_advancedChevron != null)
        {
            _advancedChevron.RenderTransform = new RotateTransform(open ? 180 : 0, 4.5, 2.75);
        }
        Window.Height = open ? ExpandedHeight : CompactHeight;
        ApplyRoundedClip();
    }

    private void PopulateInitialValues()
    {
        _txtCoordName.Text = _options.CoordinatorName ?? "";
        _txtInstallDir.Text = _options.InstallDir;
        _txtInstallDir.ToolTip = _options.InstallDir;
        UpdateDataLocation();
        _chkDesktop.IsChecked = _options.CreateDesktopShortcut;
        _chkStartMenu.IsChecked = _options.CreateStartMenuShortcut;
        _chkStartup.IsChecked = _options.LaunchAtStartup;
    }

    private void TryClose()
    {
        if (_installing) return;
        SetLanguageMenuOpen(false);
        Window.Close();
    }

    private void PickInstallDirectory()
    {
        using (var dlg = new WinForms.FolderBrowserDialog())
        {
            dlg.Description = SubwakeI18n.T("BrowseInstallDir");
            dlg.SelectedPath = _options.InstallDir;
            if (dlg.ShowDialog() == WinForms.DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                ApplyPickedInstallation(dlg.SelectedPath);
            }
        }
    }

    private bool DataLocationChanged()
    {
        return !string.IsNullOrWhiteSpace(_options.PreviousDataDir)
            && !SubwakeSetupProgram.SameFolder(_options.PreviousDataDir, _options.DataDir);
    }

    private void UpdateDataLocation()
    {
        _txtDataDir.Text = _options.DataDir;
        _txtDataDir.ToolTip = _options.DataDir;
        _btnRestoreData.ToolTip = _options.PreviousDataDir;
        _btnRestoreData.Visibility = DataLocationChanged() ? Visibility.Visible : Visibility.Collapsed;
        _badgeLegacyData.Visibility = SubwakeSetupProgram.HasDatabase(_options.DataDir)
            ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ApplyPickedInstallation(string picked)
    {
        InstallOptions saved = SubwakeSetupProgram.ReadInstallation(picked);
        if (saved == null && !string.Equals(Path.GetFileName(picked), "Subwake", StringComparison.OrdinalIgnoreCase))
        {
            picked = Path.Combine(picked, "Subwake");
            saved = SubwakeSetupProgram.ReadInstallation(picked);
        }
        if (saved != null)
        {
            // Respect edits the user already made in this wizard.
            if (_txtCoordName.Text != _options.CoordinatorName)
            {
                _options.NameExplicit = true;
                _options.CoordinatorName = _txtCoordName.Text;
            }
            if (_chkDesktop.IsChecked != _options.CreateDesktopShortcut) _options.DesktopExplicit = true;
            if (_chkStartMenu.IsChecked != _options.CreateStartMenuShortcut) _options.StartMenuExplicit = true;
            if (_chkStartup.IsChecked != _options.LaunchAtStartup) _options.StartupExplicit = true;
            _options.CreateDesktopShortcut = _chkDesktop.IsChecked == true;
            _options.CreateStartMenuShortcut = _chkStartMenu.IsChecked == true;
            _options.LaunchAtStartup = _chkStartup.IsChecked == true;
            SubwakeSetupProgram.ApplyInstallation(_options, saved);
            SubwakeI18n.SetLanguage(_options.Language);
            PopulateInitialValues();
            ApplyLocalization();
        }
        else
        {
            if (!_options.StartupExplicit && _chkStartup.IsChecked == _options.LaunchAtStartup)
            {
                _options.LaunchAtStartup = false;
                _chkStartup.IsChecked = false;
            }
            _options.InstallDir = picked;
            _txtInstallDir.Text = picked;
            _txtInstallDir.ToolTip = picked;
        }
        UpdateValidationState();
    }

    private void PickDataDirectory()
    {
        using (var dlg = new WinForms.FolderBrowserDialog())
        {
            dlg.Description = SubwakeI18n.T("BrowseDataDir");
            dlg.SelectedPath = _options.DataDir;
            if (dlg.ShowDialog() == WinForms.DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                _options.DataDir = dlg.SelectedPath;
                _options.DataExplicit = true;
                UpdateDataLocation();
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
        _txtPlaceholder.Visibility = raw.Length == 0 ? Visibility.Visible : Visibility.Collapsed;

        string cleaned;
        string err;
        bool nameOk = SubwakeSetupProgram.ValidateCoordinatorName(raw, out cleaned, out err);
        bool dirOk = !string.IsNullOrWhiteSpace(_options.InstallDir) && !string.IsNullOrWhiteSpace(_options.DataDir);
        bool focused = _txtCoordName.IsKeyboardFocused;

        if (nameOk)
        {
            _inputBoxBorder.Background = BrushFromHex("#FFFFFF");
            _inputBoxBorder.BorderBrush = focused ? BrushFromHex("#334155") : BrushFromHex("#CBD5E1");
            _txtInlineFeedback.Foreground = BrushFromHex("#64748B");
            _txtInlineFeedback.Text = SubwakeI18n.F("HintPreviewFmt", cleaned);
        }
        else if (raw.Trim().Length == 0)
        {
            _inputBoxBorder.Background = focused ? BrushFromHex("#FFFFFF") : BrushFromHex("#F8FAFC");
            _inputBoxBorder.BorderBrush = focused ? BrushFromHex("#334155") : BrushFromHex("#E2E8F0");
            _txtInlineFeedback.Foreground = BrushFromHex("#94A3B8");
            _txtInlineFeedback.Text = SubwakeI18n.T("HintRequired");
        }
        else
        {
            _inputBoxBorder.Background = BrushFromHex("#FFFFFF");
            _inputBoxBorder.BorderBrush = BrushFromHex("#EF4444");
            _txtInlineFeedback.Foreground = BrushFromHex("#DC2626");
            _txtInlineFeedback.Text = err;
        }

        _btnInstall.IsEnabled = nameOk && dirOk;
    }

    private void ShowScreen(int screen)
    {
        SetLanguageMenuOpen(false);
        _pageWelcome.Visibility = screen == 1 ? Visibility.Visible : Visibility.Collapsed;
        _pageCodex.Visibility = screen == 4 ? Visibility.Visible : Visibility.Collapsed;
        _pageInstalling.Visibility = screen == 2 ? Visibility.Visible : Visibility.Collapsed;
        _pageDone.Visibility = screen == 3 ? Visibility.Visible : Visibility.Collapsed;
        if (_langArea != null)
        {
            _langArea.Visibility = screen == 2 ? Visibility.Collapsed : Visibility.Visible;
        }

        if (screen != 1)
        {
            Window.Height = CompactHeight;
            ApplyRoundedClip();
        }
        else
        {
            Window.Height = _advancedOpen ? ExpandedHeight : CompactHeight;
            ApplyRoundedClip();
        }
    }

    private void OnInstallClick(object sender, RoutedEventArgs e)
    {
        SetLanguageMenuOpen(false);

        string cleaned;
        string err;
        if (!SubwakeSetupProgram.ValidateCoordinatorName(_txtCoordName.Text, out cleaned, out err))
        {
            _txtCoordName.Focus();
            return;
        }

        bool switched = DataLocationChanged();
        bool missing = !switched && !string.IsNullOrWhiteSpace(_options.PreviousDataDir)
            && !SubwakeSetupProgram.HasDatabase(_options.DataDir);
        if (switched || missing)
        {
            string question = switched
                ? SubwakeI18n.F("ConfirmDataSwitchFmt", _options.PreviousDataDir, _options.DataDir)
                : SubwakeI18n.F("ConfirmMissingDataFmt", _options.DataDir);
            if (MessageBox.Show(Window, question, SubwakeI18n.T("WindowTitle"), MessageBoxButton.YesNo,
                MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes)
            {
                SetAdvancedOpen(true);
                return;
            }
        }
        _options.CoordinatorName = cleaned;
        _options.Language = SubwakeI18n.CurrentCode;
        _options.CreateDesktopShortcut = _chkDesktop.IsChecked == true;
        _options.CreateStartMenuShortcut = _chkStartMenu.IsChecked == true;
        if (_chkStartup.IsChecked != _options.LaunchAtStartup) _options.StartupExplicit = true;
        _options.LaunchAtStartup = _chkStartup.IsChecked == true;

        if (!SubwakeSetupProgram.SameFolder(_consentInstallDir, _options.InstallDir) ||
            !SubwakeSetupProgram.SameFolder(_consentDataDir, _options.DataDir))
        {
            var prior = SubwakeSetupProgram.ReadInstallation(_options.InstallDir);
            _options.CodexConsentAt = prior != null && SubwakeSetupProgram.SameFolder(prior.DataDir, _options.DataDir)
                ? prior.CodexConsentAt : 0;
            _chkCodex.IsChecked = _options.CodexConsentAt > 0;
            _consentInstallDir = _options.InstallDir;
            _consentDataDir = _options.DataDir;
        }
        ShowScreen(4);
        _chkCodex.Focus();
    }

    private void ConfirmAndInstall()
    {
        if (_installing || _pageCodex.Visibility != Visibility.Visible) return;
        _options.CodexConsentAt = _chkCodex.IsChecked == true
            ? (_options.CodexConsentAt > 0 ? _options.CodexConsentAt : SubwakeSetupProgram.CurrentUnixMilliseconds()) : 0;
        _installing = true;
        _txtInstallSubtitle.Text = SubwakeI18n.F("InstallingSubtitleFmt", _options.CoordinatorName);
        UpdateProgressVisual(0, SubwakeI18n.T("StagePrepare"));
        ShowScreen(2);

        Thread worker = new Thread(RunInstallWorker);
        worker.SetApartmentState(ApartmentState.STA);
        worker.IsBackground = true;
        worker.Start();
    }

    private void UpdateProgressVisual(int pct, string stageText)
    {
        int clamped = Math.Max(0, Math.Min(100, pct));
        _txtProgressPct.Text = clamped + "%";
        _txtProgressStage.Text = stageText;

        double trackWidth = _progressTrack.ActualWidth;
        if (trackWidth <= 10) trackWidth = 396;
        _progressFill.Width = (trackWidth * clamped) / 100.0;
    }

    private void RunInstallWorker()
    {
        try
        {
            InstallEngine.Execute(_options, delegate(int pct, string message)
            {
                Window.Dispatcher.BeginInvoke((Action)delegate
                {
                    UpdateProgressVisual(pct, message);
                });
            });

            Window.Dispatcher.BeginInvoke((Action)delegate
            {
                _installing = false;
                InstallSucceeded = true;
                _txtDoneSubtitle.Text = SubwakeI18n.F("DoneSubtitleFmt", _options.CoordinatorName);
                ShowScreen(3);
            });
        }
        catch (Exception ex)
        {
            Window.Dispatcher.BeginInvoke((Action)delegate
            {
                _installing = false;
                MessageBox.Show(SubwakeI18n.F("ErrInstallFailedFmt", ex.Message),
                    SubwakeI18n.T("ErrInstallFailedTitle"), MessageBoxButton.OK, MessageBoxImage.Error);
                ShowScreen(1);
                UpdateValidationState();
            });
        }
    }

    internal void RunPreviewSnapshotExport(string outputDir)
    {
        Directory.CreateDirectory(outputDir);
        Window.WindowStartupLocation = WindowStartupLocation.Manual;
        Window.Left = -32000;
        Window.Top = -32000;
        Window.ShowActivated = false;
        Window.Show();

        string sampleName = SubwakeI18n.T("SampleAssistantName");

        // 1. Clean default empty welcome
        SetAdvancedOpen(false);
        _txtCoordName.Text = "";
        ShowScreen(1);
        UpdateValidationState();
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step1-empty.png"));

        // 2. Language dropdown open
        SetLanguageMenuOpen(true);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step1-langmenu.png"));
        SetLanguageMenuOpen(false);

        // 3. Clean welcome with name entered
        _txtCoordName.Text = sampleName;
        UpdateValidationState();
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step1-filled.png"));

        // 4. Expanded custom options drawer
        SetAdvancedOpen(true);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step1-expanded.png"));

        ShowScreen(4);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step1-consent.png"));

        // 5. Serene installing state
        _options.CoordinatorName = sampleName;
        _txtInstallSubtitle.Text = SubwakeI18n.F("InstallingSubtitleFmt", sampleName);
        ShowScreen(2);
        UpdateProgressVisual(68, SubwakeI18n.T("StageConfigureCore"));
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step2-progress.png"));

        // 6. Crisp done state
        InstallSucceeded = true;
        _txtDoneSubtitle.Text = SubwakeI18n.F("DoneSubtitleFmt", sampleName);
        ShowScreen(3);
        SaveWindowPng(System.IO.Path.Combine(outputDir, "v2-step3-done.png"));

        Window.Close();
    }

    private void SaveWindowPng(string filePath)
    {
        Window.UpdateLayout();
        ApplyRoundedClip();
        var root = (FrameworkElement)Window.Content;
        root.Measure(new Size(Window.Width, Window.Height));
        root.Arrange(new Rect(0, 0, Window.Width, Window.Height));
        root.UpdateLayout();
        ApplyRoundedClip();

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
        Title=""Subwake Setup""
        Width=""540"" Height=""456""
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
    <!-- Subtle window control buttons -->
    <Style x:Key=""WinCtrlBtn"" TargetType=""Button"">
      <Setter Property=""Width"" Value=""30""/>
      <Setter Property=""Height"" Value=""28""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#94A3B8""/>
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
                <Setter TargetName=""bd"" Property=""Background"" Value=""#F1F5F9""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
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
                <Setter TargetName=""bd"" Property=""Background"" Value=""#FEE2E2""/>
                <Setter Property=""Foreground"" Value=""#DC2626""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Quiet Language Switcher Pill -->
    <Style x:Key=""LangPillBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""26""/>
      <Setter Property=""Padding"" Value=""8,0,7,0""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#64748B""/>
      <Setter Property=""BorderThickness"" Value=""0""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""7"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#F1F5F9""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Language Dropdown Row Button -->
    <Style x:Key=""LangMenuItemBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""30""/>
      <Setter Property=""Padding"" Value=""10,0""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#334155""/>
      <Setter Property=""HorizontalContentAlignment"" Value=""Stretch""/>
      <Setter Property=""BorderThickness"" Value=""0""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""7"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Stretch"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#F1F5F9""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Primary Matte Obsidian CTA -->
    <Style x:Key=""PrimaryCtaBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""44""/>
      <Setter Property=""Background"" Value=""#111318""/>
      <Setter Property=""Foreground"" Value=""#FFFFFF""/>
      <Setter Property=""FontSize"" Value=""14""/>
      <Setter Property=""FontWeight"" Value=""SemiBold""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""11"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#232732""/>
              </Trigger>
              <Trigger Property=""IsPressed"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#090A0D""/>
              </Trigger>
              <Trigger Property=""IsEnabled"" Value=""False"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#ECEFF3""/>
                <Setter Property=""Foreground"" Value=""#9CA3AF""/>
                <Setter Property=""Cursor"" Value=""Arrow""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Quiet text link button -->
    <Style x:Key=""LinkBtn"" TargetType=""Button"">
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#64748B""/>
      <Setter Property=""FontSize"" Value=""12.2""/>
      <Setter Property=""BorderThickness"" Value=""0""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Padding"" Value=""8,4""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""6"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#F1F5F9""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Inline Change Path Button -->
    <Style x:Key=""InlineBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""26""/>
      <Setter Property=""Padding"" Value=""10,0""/>
      <Setter Property=""Background"" Value=""#FFFFFF""/>
      <Setter Property=""Foreground"" Value=""#334155""/>
      <Setter Property=""BorderBrush"" Value=""#DCE2EB""/>
      <Setter Property=""FontSize"" Value=""11.5""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" BorderBrush=""{TemplateBinding BorderBrush}"" BorderThickness=""1"" CornerRadius=""6"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#F1F5F9""/>
                <Setter TargetName=""bd"" Property=""BorderBrush"" Value=""#CBD5E1""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Clean Minimal Light Checkbox -->
    <Style x:Key=""CleanCheck"" TargetType=""CheckBox"">
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Foreground"" Value=""#475569""/>
      <Setter Property=""FontSize"" Value=""11.8""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""CheckBox"">
            <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
              <Border x:Name=""box"" Width=""15"" Height=""15"" CornerRadius=""4"" Background=""#FFFFFF"" BorderBrush=""#CBD5E1"" BorderThickness=""1.2"" VerticalAlignment=""Center"" Margin=""0,0,6,0"">
                <Path x:Name=""chk"" Data=""M1,4.6 L3.6,7.2 L8.6,1.8"" Stroke=""#FFFFFF"" StrokeThickness=""1.8"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" HorizontalAlignment=""Center"" VerticalAlignment=""Center"" Visibility=""Collapsed""/>
              </Border>
              <ContentPresenter VerticalAlignment=""Center""/>
            </StackPanel>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsChecked"" Value=""True"">
                <Setter TargetName=""box"" Property=""Background"" Value=""#111318""/>
                <Setter TargetName=""box"" Property=""BorderBrush"" Value=""#111318""/>
                <Setter TargetName=""chk"" Property=""Visibility"" Value=""Visible""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
              </Trigger>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""box"" Property=""BorderBrush"" Value=""#64748B""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <!-- Soft Floating Card Outer Shadow Margin -->
  <Grid Margin=""20"">
    <Border CornerRadius=""18"" BorderBrush=""#E5E7EB"" BorderThickness=""1"">
      <Border.Background>
        <LinearGradientBrush StartPoint=""0,0"" EndPoint=""0,1"">
          <GradientStop Color=""#F9FBFD"" Offset=""0.0""/>
          <GradientStop Color=""#FFFFFF"" Offset=""0.38""/>
          <GradientStop Color=""#FFFFFF"" Offset=""1.0""/>
        </LinearGradientBrush>
      </Border.Background>
      <Border.Effect>
        <DropShadowEffect Color=""#0F172A"" BlurRadius=""26"" ShadowDepth=""6"" Opacity=""0.18""/>
      </Border.Effect>

      <Grid x:Name=""ShellGrid"">
        <Grid.RowDefinitions>
          <RowDefinition Height=""42""/>
          <RowDefinition Height=""*""/>
        </Grid.RowDefinitions>

        <!-- Minimal Draggable Top Bar -->
        <Grid x:Name=""TopBar"" Grid.Row=""0"" Background=""Transparent"">
          <TextBlock Text=""Subwake " + SubwakeSetupProgram.AppVersion + @""" FontSize=""11.5"" Foreground=""#CBD5E1"" VerticalAlignment=""Center"" Margin=""20,0,0,0""/>
          <StackPanel Orientation=""Horizontal"" HorizontalAlignment=""Right"" VerticalAlignment=""Center"" Margin=""0,0,10,0"">
            <StackPanel x:Name=""LangArea"" Orientation=""Horizontal"" VerticalAlignment=""Center"">
              <Button x:Name=""BtnLanguage"" Style=""{StaticResource LangPillBtn}"">
                <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                  <Viewbox Width=""13"" Height=""13"" VerticalAlignment=""Center"">
                    <Canvas Width=""16"" Height=""16"">
                      <Ellipse Canvas.Left=""1.5"" Canvas.Top=""1.5"" Width=""13"" Height=""13"" Stroke=""#64748B"" StrokeThickness=""1.3""/>
                      <Path Data=""M1.8,8 L14.2,8 M8,1.5 C5.4,4 5.4,12 8,14.5 M8,1.5 C10.6,4 10.6,12 8,14.5"" Stroke=""#64748B"" StrokeThickness=""1.15""/>
                    </Canvas>
                  </Viewbox>
                  <TextBlock x:Name=""TxtLanguageLabel"" Text=""简体中文"" FontSize=""11.5"" FontWeight=""Medium"" VerticalAlignment=""Center"" Margin=""5,0,4,0""/>
                  <Path x:Name=""LangChevron"" Data=""M1,1.2 L3.5,3.8 L6,1.2"" Stroke=""#94A3B8"" StrokeThickness=""1.3"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" Width=""7"" Height=""4.5"" VerticalAlignment=""Center"" Margin=""0,1,0,0""/>
                </StackPanel>
              </Button>
              <Border Width=""1"" Height=""13"" Background=""#E2E8F0"" VerticalAlignment=""Center"" Margin=""4,0,6,0""/>
            </StackPanel>
            <Button x:Name=""BtnMinimize"" Style=""{StaticResource WinCtrlBtn}"" Content=""─"" Margin=""0,0,2,0""/>
            <Button x:Name=""BtnClose"" Style=""{StaticResource WinCloseBtn}"" Content=""✕""/>
          </StackPanel>
        </Grid>

        <!-- ==================== SCREEN 1: WELCOME & NAMING ==================== -->
        <Grid x:Name=""PageWelcome"" Grid.Row=""1"">
          <StackPanel HorizontalAlignment=""Center"" VerticalAlignment=""Top"" Width=""396"" Margin=""0,10,0,20"">

            <!-- Authentic Subwake Squircle App Icon -->
            <Border Width=""68"" Height=""68"" CornerRadius=""18"" Background=""#0E0F12"" HorizontalAlignment=""Center"">
              <Border.Effect>
                <DropShadowEffect Color=""#0F172A"" BlurRadius=""18"" ShadowDepth=""5"" Opacity=""0.22""/>
              </Border.Effect>
              <Viewbox Width=""46"" Height=""46"">
                <Canvas Width=""1024"" Height=""1024"">
                  <Path Data=""" + SubwakeMarkPathData + @""" Fill=""#FFFFFF""/>
                </Canvas>
              </Viewbox>
            </Border>

            <TextBlock Text=""Subwake"" FontSize=""23"" FontWeight=""Bold"" Foreground=""#0F172A"" HorizontalAlignment=""Center"" Margin=""0,16,0,0""/>
            <TextBlock x:Name=""TxtWelcomeSubtitle"" FontSize=""13"" Foreground=""#64748B"" HorizontalAlignment=""Center"" TextAlignment=""Center"" TextWrapping=""Wrap"" Margin=""0,6,0,24""/>

            <!-- Clean Single Focus Input -->
            <Border x:Name=""InputBoxBorder"" Height=""44"" Background=""#F8FAFC"" BorderBrush=""#E2E8F0"" BorderThickness=""1.3"" CornerRadius=""11"" Padding=""14,0"">
              <Grid VerticalAlignment=""Center"">
                <TextBlock x:Name=""TxtPlaceholder"" FontSize=""13.2"" Foreground=""#94A3B8"" VerticalAlignment=""Center"" IsHitTestVisible=""False"" Margin=""2,0,0,0"" TextTrimming=""CharacterEllipsis""/>
                <TextBox x:Name=""TxtCoordName"" Background=""Transparent"" BorderThickness=""0"" Foreground=""#0F172A"" CaretBrush=""#0F172A"" SelectionBrush=""#220F172A"" FontSize=""14.5"" FontWeight=""Medium"" MaxLength=""32"" VerticalContentAlignment=""Center""/>
              </Grid>
            </Border>

            <TextBlock x:Name=""TxtInlineFeedback"" FontSize=""11.5"" Foreground=""#94A3B8"" HorizontalAlignment=""Center"" TextAlignment=""Center"" TextWrapping=""Wrap"" MinHeight=""17"" Margin=""0,8,0,16""/>

            <!-- Single Confident Primary Action -->
            <Button x:Name=""BtnInstall"" Style=""{StaticResource PrimaryCtaBtn}""/>

            <!-- Quiet Custom Options Toggle -->
            <Button x:Name=""BtnToggleAdvanced"" Style=""{StaticResource LinkBtn}"" HorizontalAlignment=""Center"" Margin=""0,16,0,0"">
              <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                <TextBlock x:Name=""TxtAdvancedToggleLabel"" VerticalAlignment=""Center""/>
                <Path x:Name=""AdvancedChevron"" Data=""M1,1.2 L4.5,4.7 L8,1.2"" Stroke=""#64748B"" StrokeThickness=""1.4"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" Width=""9"" Height=""5.5"" Margin=""5,1,0,0"" VerticalAlignment=""Center""/>
              </StackPanel>
            </Button>

            <!-- Collapsible Clean Drawer (Hidden by Default) -->
            <Border x:Name=""AdvancedDrawer"" Visibility=""Collapsed"" Background=""#F8FAFC"" BorderBrush=""#E6EBF2"" BorderThickness=""1"" CornerRadius=""12"" Padding=""14,12"" Margin=""0,10,0,0"">
              <StackPanel>
                <!-- Install Path -->
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""*""/>
                    <ColumnDefinition Width=""Auto""/>
                  </Grid.ColumnDefinitions>
                  <StackPanel Margin=""0,0,10,0"" VerticalAlignment=""Center"">
                    <TextBlock x:Name=""LblInstallDir"" FontSize=""11"" FontWeight=""SemiBold"" Foreground=""#64748B""/>
                    <TextBlock x:Name=""TxtInstallDir"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.2"" Foreground=""#334155"" Margin=""0,2,0,0"" TextTrimming=""CharacterEllipsis""/>
                  </StackPanel>
                  <Button x:Name=""BtnBrowseInstall"" Grid.Column=""1"" Style=""{StaticResource InlineBtn}"" VerticalAlignment=""Center""/>
                </Grid>

                <Border Height=""1"" Background=""#EAEFF5"" Margin=""0,10""/>

                <!-- Data Path -->
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""*""/>
                    <ColumnDefinition Width=""Auto""/>
                  </Grid.ColumnDefinitions>
                  <StackPanel Margin=""0,0,10,0"" VerticalAlignment=""Center"">
                    <StackPanel Orientation=""Horizontal"">
                      <TextBlock x:Name=""LblDataDir"" FontSize=""11"" FontWeight=""SemiBold"" Foreground=""#64748B""/>
                      <Border x:Name=""BadgeLegacyData"" Background=""#ECFDF5"" BorderBrush=""#A7F3D0"" BorderThickness=""1"" CornerRadius=""4"" Padding=""5,0.5"" Margin=""6,0,0,0"" Visibility=""Collapsed"">
                        <TextBlock x:Name=""TxtBadgeLegacyData"" FontSize=""9.5"" FontWeight=""SemiBold"" Foreground=""#059669""/>
                      </Border>
                    </StackPanel>
                    <TextBlock x:Name=""TxtDataDir"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.2"" Foreground=""#334155"" Margin=""0,2,0,0"" TextTrimming=""CharacterEllipsis""/>
                  </StackPanel>
                  <StackPanel Grid.Column=""1"" Orientation=""Horizontal"" VerticalAlignment=""Center"">
                    <Button x:Name=""BtnRestoreData"" Style=""{StaticResource InlineBtn}"" Margin=""0,0,6,0"" Visibility=""Collapsed""/>
                    <Button x:Name=""BtnBrowseData"" Style=""{StaticResource InlineBtn}""/>
                  </StackPanel>
                </Grid>

                <Border Height=""1"" Background=""#EAEFF5"" Margin=""0,10""/>

                <!-- Minimal Inline Checkboxes (auto-sized with fluid gaps for all locales) -->
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width=""Auto""/>
                    <ColumnDefinition Width=""*""/>
                    <ColumnDefinition Width=""Auto""/>
                    <ColumnDefinition Width=""*""/>
                    <ColumnDefinition Width=""Auto""/>
                  </Grid.ColumnDefinitions>
                  <CheckBox x:Name=""ChkDesktop"" Grid.Column=""0"" Style=""{StaticResource CleanCheck}""/>
                  <CheckBox x:Name=""ChkStartMenu"" Grid.Column=""2"" Style=""{StaticResource CleanCheck}""/>
                  <CheckBox x:Name=""ChkStartup"" Grid.Column=""4"" Style=""{StaticResource CleanCheck}""/>
                </Grid>
              </StackPanel>
            </Border>
          </StackPanel>
        </Grid>

        <Grid x:Name=""PageCodex"" Visibility=""Collapsed"" Grid.Row=""1"" Margin=""42,12,42,22"">
          <Grid.RowDefinitions>
            <RowDefinition Height=""Auto""/>
            <RowDefinition Height=""*""/>
            <RowDefinition Height=""Auto""/>
            <RowDefinition Height=""Auto""/>
          </Grid.RowDefinitions>
          <TextBlock x:Name=""TxtCodexTitle"" FontSize=""21"" FontWeight=""SemiBold"" Foreground=""#0F172A"" TextWrapping=""Wrap""/>
          <ScrollViewer Grid.Row=""1"" Margin=""0,13,0,14"" VerticalScrollBarVisibility=""Auto"">
            <StackPanel>
              <TextBlock x:Name=""TxtCodexDetail"" FontSize=""13"" LineHeight=""20"" Foreground=""#334155"" TextWrapping=""Wrap""/>
              <TextBlock x:Name=""TxtCodexChoice"" Margin=""0,10,0,0"" FontSize=""12.5"" LineHeight=""19"" Foreground=""#475569"" TextWrapping=""Wrap""/>
            </StackPanel>
          </ScrollViewer>
          <Border Grid.Row=""2"" Background=""#F8FAFC"" BorderBrush=""#E2E8F0"" BorderThickness=""1"" Padding=""13,12"" CornerRadius=""10"">
            <CheckBox x:Name=""ChkCodex"" IsChecked=""False"" FontWeight=""SemiBold"" FontSize=""13"" Style=""{StaticResource CleanCheck}""/>
          </Border>
          <Grid Grid.Row=""3"" Margin=""0,20,0,0"">
            <Grid.ColumnDefinitions><ColumnDefinition Width=""Auto""/><ColumnDefinition Width=""*""/></Grid.ColumnDefinitions>
            <Button x:Name=""BtnConsentBack"" Style=""{StaticResource LinkBtn}"" Margin=""0,0,20,0"" Padding=""12,0""/>
            <Button x:Name=""BtnConsentInstall"" Grid.Column=""1"" Style=""{StaticResource PrimaryCtaBtn}""/>
          </Grid>
        </Grid>

        <!-- ==================== SCREEN 2: SERENE INSTALLING ==================== -->
        <Grid x:Name=""PageInstalling"" Grid.Row=""1"" Visibility=""Collapsed"">
          <StackPanel HorizontalAlignment=""Center"" VerticalAlignment=""Center"" Width=""396"" Margin=""0,-20,0,0"">
            <Border Width=""68"" Height=""68"" CornerRadius=""18"" Background=""#0E0F12"" HorizontalAlignment=""Center"">
              <Border.Effect>
                <DropShadowEffect Color=""#0F172A"" BlurRadius=""18"" ShadowDepth=""5"" Opacity=""0.22""/>
              </Border.Effect>
              <Viewbox Width=""46"" Height=""46"">
                <Canvas Width=""1024"" Height=""1024"">
                  <Path Data=""" + SubwakeMarkPathData + @""" Fill=""#FFFFFF""/>
                </Canvas>
              </Viewbox>
            </Border>

            <TextBlock x:Name=""TxtInstallingTitle"" FontSize=""21"" FontWeight=""Bold"" Foreground=""#0F172A"" HorizontalAlignment=""Center"" Margin=""0,20,0,0""/>
            <TextBlock x:Name=""TxtInstallSubtitle"" FontSize=""13"" Foreground=""#64748B"" HorizontalAlignment=""Center"" TextAlignment=""Center"" TextWrapping=""Wrap"" Margin=""0,6,0,34""/>

            <!-- Whisper-thin Modern Progress Track -->
            <Border x:Name=""ProgressTrack"" Height=""5"" Background=""#ECEFF4"" CornerRadius=""2.5"" ClipToBounds=""True"">
              <Border x:Name=""ProgressFill"" HorizontalAlignment=""Left"" Width=""0"" Height=""5"" CornerRadius=""2.5"" Background=""#111318""/>
            </Border>

            <Grid Margin=""0,10,0,0"">
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width=""*""/>
                <ColumnDefinition Width=""Auto""/>
              </Grid.ColumnDefinitions>
              <TextBlock x:Name=""TxtProgressStage"" Grid.Column=""0"" FontSize=""12"" Foreground=""#64748B"" TextTrimming=""CharacterEllipsis"" Margin=""0,0,12,0""/>
              <TextBlock x:Name=""TxtProgressPct"" Grid.Column=""1"" Text=""0%"" FontSize=""12"" FontWeight=""SemiBold"" Foreground=""#0F172A""/>
            </Grid>
          </StackPanel>
        </Grid>

        <!-- ==================== SCREEN 3: CRISP COMPLETE ==================== -->
        <Grid x:Name=""PageDone"" Grid.Row=""1"" Visibility=""Collapsed"">
          <StackPanel HorizontalAlignment=""Center"" VerticalAlignment=""Center"" Width=""396"" Margin=""0,-12,0,0"">
            <Border Width=""64"" Height=""64"" CornerRadius=""32"" Background=""#ECFDF5"" BorderBrush=""#D1FAE5"" BorderThickness=""1"" HorizontalAlignment=""Center"">
              <Path Data=""M2,11.5 L9,18.5 L23,4"" Stroke=""#10B981"" StrokeThickness=""3"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>

            <TextBlock x:Name=""TxtDoneTitle"" FontSize=""22"" FontWeight=""Bold"" Foreground=""#0F172A"" HorizontalAlignment=""Center"" Margin=""0,18,0,0""/>
            <TextBlock x:Name=""TxtDoneSubtitle"" FontSize=""13.5"" Foreground=""#64748B"" HorizontalAlignment=""Center"" TextAlignment=""Center"" TextWrapping=""Wrap"" Margin=""0,6,0,32""/>

            <Button x:Name=""BtnLaunchNow"" Style=""{StaticResource PrimaryCtaBtn}""/>
            <Button x:Name=""BtnFinishLater"" Style=""{StaticResource LinkBtn}"" HorizontalAlignment=""Center"" Margin=""0,12,0,0""/>
          </StackPanel>
        </Grid>

        <!-- ==================== FLOATING LANGUAGE DROPDOWN OVERLAY ==================== -->
        <Grid x:Name=""LangOverlay"" Grid.RowSpan=""2"" Panel.ZIndex=""50"" Visibility=""Collapsed"">
          <Border x:Name=""LangBackdrop"" Background=""#01000000""/>
          <Border HorizontalAlignment=""Right"" VerticalAlignment=""Top"" Margin=""0,38,83,0"" Width=""156"" Background=""#FFFFFF"" BorderBrush=""#E2E8F0"" BorderThickness=""1"" CornerRadius=""12"" Padding=""5"">
            <Border.Effect>
              <DropShadowEffect Color=""#0F172A"" BlurRadius=""20"" ShadowDepth=""5"" Opacity=""0.14""/>
            </Border.Effect>
            <StackPanel x:Name=""LangMenuItems""/>
          </Border>
        </Grid>

      </Grid>
    </Border>
  </Grid>
</Window>";
    }
}
