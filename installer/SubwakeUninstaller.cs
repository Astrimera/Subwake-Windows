using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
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
using Microsoft.Win32;

internal static class SubwakeUninstallerProgram
{
    private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Subwake";
    private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    [STAThread]
    private static int Main(string[] args)
    {
        bool silent = false;
        bool removeData = false;
        string explicitLang = null;
        if (args != null)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i] ?? "";
                string lower = arg.ToLowerInvariant();
                if (lower == "--silent" || lower == "/s" || lower == "-s") silent = true;
                else if (lower == "--remove-data") removeData = true;
                else if ((lower == "--lang" || lower == "--language") && i + 1 < args.Length) explicitLang = args[++i];
                else if (lower.StartsWith("--lang=")) explicitLang = arg.Substring("--lang=".Length);
                else if (lower.StartsWith("--language=")) explicitLang = arg.Substring("--language=".Length);
            }
        }

        string installDir = System.IO.Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory)
            .TrimEnd(System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar);
        string dataDir = ResolveConfiguredDataDir(installDir);
        string coordName = ResolveConfiguredCoordinatorName(installDir);
        string savedLang = ResolveConfiguredLanguage(installDir);

        if (!string.IsNullOrWhiteSpace(explicitLang))
        {
            SubwakeI18n.SetLanguage(explicitLang);
        }
        else if (!string.IsNullOrWhiteSpace(savedLang))
        {
            SubwakeI18n.SetLanguage(savedLang);
        }
        else
        {
            SubwakeI18n.SetLanguage(SubwakeI18n.DetectSystemLanguage());
        }

        if (!silent)
        {
            var app = new Application();
            app.ShutdownMode = ShutdownMode.OnMainWindowClose;
            var dlg = new UninstallWindow(installDir, dataDir, coordName);
            app.MainWindow = dlg.Window;
            app.Run(dlg.Window);
            if (!dlg.Confirmed)
            {
                return 0;
            }
            removeData = dlg.RemoveUserData;
        }

        try
        {
            PerformUninstall(installDir, dataDir, removeData);
            if (!silent)
            {
                MessageBox.Show(SubwakeI18n.T("UninstDoneMsg"), SubwakeI18n.T("UninstTitle"), MessageBoxButton.OK, MessageBoxImage.Information);
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (!silent)
            {
                MessageBox.Show(SubwakeI18n.F("UninstErrorFmt", ex.Message), SubwakeI18n.T("UninstTitle"), MessageBoxButton.OK, MessageBoxImage.Error);
            }
            return 1;
        }
    }

    private static Dictionary<string, object> ReadInstallConfig(string installDir)
    {
        try
        {
            string cfgPath = System.IO.Path.Combine(installDir, "install-config.json");
            if (!File.Exists(cfgPath)) return null;
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(cfgPath, Encoding.UTF8));
        }
        catch
        {
            return null;
        }
    }

    private static string ResolveConfiguredDataDir(string installDir)
    {
        var map = ReadInstallConfig(installDir);
        if (map != null && map.ContainsKey("data_dir") && map["data_dir"] is string)
        {
            string d = ((string)map["data_dir"]).Trim();
            if (d.Length > 0) return d;
        }
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return System.IO.Path.Combine(local, "Subwake", "backend-v1");
    }

    private static string ResolveConfiguredCoordinatorName(string installDir)
    {
        var map = ReadInstallConfig(installDir);
        if (map != null && map.ContainsKey("coordinator_name") && map["coordinator_name"] is string)
        {
            return ((string)map["coordinator_name"]).Trim();
        }
        return "";
    }

    private static string ResolveConfiguredLanguage(string installDir)
    {
        var map = ReadInstallConfig(installDir);
        if (map != null && map.ContainsKey("language") && map["language"] is string)
        {
            return ((string)map["language"]).Trim();
        }
        return "";
    }

    private static bool IsSafeInstallDir(string installDir)
    {
        if (string.IsNullOrWhiteSpace(installDir) || installDir.Length < 6) return false;
        string root = System.IO.Path.GetPathRoot(installDir);
        if (string.Equals(installDir.TrimEnd('\\'), root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }
        return File.Exists(System.IO.Path.Combine(installDir, "Subwake.exe"))
            || File.Exists(System.IO.Path.Combine(installDir, "install-config.json"))
            || File.Exists(System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe"));
    }

    private static void PerformUninstall(string installDir, string dataDir, bool removeData)
    {
        if (!IsSafeInstallDir(installDir))
        {
            throw new InvalidOperationException(SubwakeI18n.F("UninstInvalidDirFmt", installDir));
        }

        var manifest = SubwakeUninstallFiles.Manifest();
        if (SubwakeUninstallFiles.HasLink(installDir))
            throw new InvalidOperationException(SubwakeI18n.F("UninstInvalidDirFmt", installDir));
        StopProcessesInDir(installDir, dataDir);
        SubwakeUninstallFiles.RemovePayload(installDir, dataDir, manifest);
        RemoveShortcutsAndRegistry(installDir);
        if (removeData)
        {
            SubwakeUninstallFiles.RemoveData(dataDir, installDir);
            string profile = System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Subwake", "profile");
            if (!SubwakeUninstallFiles.Within(installDir, profile))
                SubwakeUninstallFiles.RemoveDataTree(profile);
        }

        ScheduleSelfDelete(Assembly.GetExecutingAssembly().Location);
    }

    private static void StopProcessesInDir(string installDir, string dataDir)
    {
        string prefix = installDir.EndsWith("\\") ? installDir : (installDir + "\\");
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
                    Uri endpoint;
                    if (pid > 0 && IsProcessInsideDir(pid, prefix) && !string.IsNullOrEmpty(token)
                        && Uri.TryCreate(baseUrl, UriKind.Absolute, out endpoint) && endpoint.Scheme == "http"
                        && endpoint.IsLoopback && endpoint.UserInfo.Length == 0)
                    {
                        var req = (HttpWebRequest)WebRequest.Create(new Uri(endpoint, "/admin/shutdown"));
                        req.Method = "POST";
                        req.Proxy = null;
                        req.AllowAutoRedirect = false;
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
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    using (p)
                    {
                        if (p.Id == myPid) continue;
                        if (IsProcessInsideDir(p.Id, prefix))
                        {
                            try { p.Kill(); p.WaitForExit(3000); } catch { }
                        }
                    }
                }
            }
            catch { }
        }
    }

    private static bool IsProcessInsideDir(int pid, string prefix)
    {
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                string exe = p.MainModule != null ? p.MainModule.FileName : null;
                return !string.IsNullOrEmpty(exe)
                    && System.IO.Path.GetFullPath(exe).StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
            }
        }
        catch
        {
            return false;
        }
    }

    private static void DeleteOwnedShortcut(string path, string launcher, string uninstaller)
    {
        if (!File.Exists(path) || SubwakeUninstallFiles.HasLink(path)) return;
        object shell = null;
        object link = null;
        try
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell", true);
            shell = Activator.CreateInstance(shellType);
            link = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
            string target = link.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, link, null) as string;
            if (string.Equals(target, launcher, StringComparison.OrdinalIgnoreCase)
                || string.Equals(target, uninstaller, StringComparison.OrdinalIgnoreCase)) File.Delete(path);
        }
        finally
        {
            if (link != null) System.Runtime.InteropServices.Marshal.FinalReleaseComObject(link);
            if (shell != null) System.Runtime.InteropServices.Marshal.FinalReleaseComObject(shell);
        }
    }

    private static void RemoveShortcutsAndRegistry(string installDir)
    {
        string launcher = System.IO.Path.Combine(installDir, "Subwake.exe");
        string uninstaller = System.IO.Path.Combine(installDir, "Uninstall-Subwake.exe");
        try
        {
            DeleteOwnedShortcut(System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Subwake.lnk"), launcher, uninstaller);
            string start = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Subwake");
            if (Directory.Exists(start) && !SubwakeUninstallFiles.HasLink(start))
            {
                foreach (string path in Directory.GetFiles(start, "*.lnk")) DeleteOwnedShortcut(path, launcher, uninstaller);
                SubwakeUninstallFiles.RemoveEmpty(start);
            }
        }
        catch { }

        using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
        {
            if (run != null && string.Equals(run.GetValue("Subwake") as string, "\"" + launcher + "\"", StringComparison.OrdinalIgnoreCase))
                run.DeleteValue("Subwake", false);
        }
        string location;
        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallRegKey))
            location = key == null ? null : key.GetValue("InstallLocation") as string;
        if (string.Equals(location, installDir, StringComparison.OrdinalIgnoreCase))
            Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false);
    }

    private static void ScheduleSelfDelete(string selfExe)
    {
        // Paths are environment data, never PowerShell source. Only the original executable
        // and its empty parent directory qualify for deferred cleanup.
        const string script = @"
$p = $env:SUBWAKE_UNINSTALL_FILE
$root = [IO.Path]::GetDirectoryName($p)
Wait-Process -Id ([int]$env:SUBWAKE_UNINSTALL_PID) -ErrorAction SilentlyContinue
for ($d = $p; $null -ne $d; $d = [IO.Path]::GetDirectoryName($d)) {
    if ([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) { exit }
}
if ([IO.File]::GetLastWriteTimeUtc($p).Ticks -ne [long]$env:SUBWAKE_UNINSTALL_STAMP) { exit }
[IO.File]::Delete($p)
try { [IO.Directory]::Delete($root, $false) } catch [IO.IOException] {}
";
        string powershell = System.IO.Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        var start = new ProcessStartInfo(powershell, "-NoProfile -NonInteractive -EncodedCommand " +
            Convert.ToBase64String(Encoding.Unicode.GetBytes(script))) {
            CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, UseShellExecute = false,
            WorkingDirectory = System.IO.Path.GetTempPath()
        };
        start.EnvironmentVariables["SUBWAKE_UNINSTALL_FILE"] = selfExe;
        start.EnvironmentVariables["SUBWAKE_UNINSTALL_PID"] = Process.GetCurrentProcess().Id.ToString();
        start.EnvironmentVariables["SUBWAKE_UNINSTALL_STAMP"] = File.GetLastWriteTimeUtc(selfExe).Ticks.ToString();
        using (Process cleanup = Process.Start(start)) { }
    }
}

internal sealed class UninstallWindow
{
    public Window Window { get; private set; }
    public bool Confirmed { get; private set; }
    public bool RemoveUserData { get; private set; }

    private readonly string _coordName;
    private bool _langMenuOpen;
    private TextBlock _txtTitle;
    private TextBlock _txtSubtitle;
    private TextBlock _txtRemoveData;
    private TextBlock _txtLanguageLabel;
    private System.Windows.Shapes.Path _langChevron;
    private Button _btnLanguage;
    private Button _btnClose;
    private Button _btnCancel;
    private Button _btnConfirm;
    private Grid _langOverlay;
    private Border _langBackdrop;
    private StackPanel _langMenuItems;

    public UninstallWindow(string installDir, string dataDir, string coordName)
    {
        _coordName = coordName ?? "";
        Window = (Window)XamlReader.Parse(BuildXaml());

        var shellGrid = (Grid)Window.FindName("ShellGrid");
        _txtTitle = (TextBlock)Window.FindName("TxtTitle");
        _txtSubtitle = (TextBlock)Window.FindName("TxtSubtitle");
        _txtRemoveData = (TextBlock)Window.FindName("TxtRemoveData");
        var txtDataPath = (TextBlock)Window.FindName("TxtDataPath");
        var chkRemove = (CheckBox)Window.FindName("ChkRemoveData");
        _btnLanguage = (Button)Window.FindName("BtnLanguage");
        _txtLanguageLabel = (TextBlock)Window.FindName("TxtLanguageLabel");
        _langChevron = (System.Windows.Shapes.Path)Window.FindName("LangChevron");
        _langOverlay = (Grid)Window.FindName("LangOverlay");
        _langBackdrop = (Border)Window.FindName("LangBackdrop");
        _langMenuItems = (StackPanel)Window.FindName("LangMenuItems");
        _btnClose = (Button)Window.FindName("BtnClose");
        _btnCancel = (Button)Window.FindName("BtnCancel");
        _btnConfirm = (Button)Window.FindName("BtnConfirm");
        var topBar = (UIElement)Window.FindName("TopBar");

        txtDataPath.Text = dataDir;
        txtDataPath.ToolTip = dataDir;

        if (shellGrid != null)
        {
            shellGrid.SizeChanged += delegate
            {
                shellGrid.Clip = new RectangleGeometry(
                    new Rect(0, 0, shellGrid.ActualWidth, shellGrid.ActualHeight),
                    15.5,
                    15.5);
            };
        }

        topBar.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
        {
            if (_langMenuOpen) return;
            if (e.LeftButton == MouseButtonState.Pressed && !_btnLanguage.IsMouseOver)
            {
                try { Window.DragMove(); } catch { }
            }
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
        _btnLanguage.Click += delegate { SetLanguageMenuOpen(!_langMenuOpen); };
        _langBackdrop.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
        {
            SetLanguageMenuOpen(false);
            e.Handled = true;
        };
        _btnClose.Click += delegate { Confirmed = false; Window.Close(); };
        _btnCancel.Click += delegate { Confirmed = false; Window.Close(); };
        _btnConfirm.Click += delegate
        {
            RemoveUserData = chkRemove.IsChecked == true;
            Confirmed = true;
            Window.Close();
        };

        ApplyLocalization();
    }

    private static SolidColorBrush BrushFromHex(string hex)
    {
        return new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex));
    }

    private void SetLanguageMenuOpen(bool open)
    {
        _langMenuOpen = open;
        _langOverlay.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
        if (_langChevron != null)
        {
            _langChevron.RenderTransform = new RotateTransform(open ? 180 : 0, 3.5, 2.25);
        }
        if (open) BuildLanguageMenu();
    }

    private void BuildLanguageMenu()
    {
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
                FontSize = 12,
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
                Background = selected ? BrushFromHex("#F1F5F9") : Brushes.Transparent
            };
            string codeCopy = lang.Code;
            btn.Click += delegate
            {
                SubwakeI18n.SetLanguage(codeCopy);
                SetLanguageMenuOpen(false);
                ApplyLocalization();
            };
            _langMenuItems.Children.Add(btn);
        }
    }

    private void ApplyLocalization()
    {
        InstallerLanguageOption lang = SubwakeI18n.CurrentLanguage;
        Window.Title = SubwakeI18n.T("UninstTitle");
        Window.FontFamily = new FontFamily(lang.FontFamily);

        _txtLanguageLabel.Text = lang.NativeName;
        _btnLanguage.ToolTip = SubwakeI18n.T("TooltipLanguage");
        _btnClose.ToolTip = SubwakeI18n.T("TooltipClose");

        _txtTitle.Text = SubwakeI18n.T("UninstTitle");
        _txtSubtitle.Text = string.IsNullOrEmpty(_coordName)
            ? SubwakeI18n.T("UninstSubtitleDefault")
            : SubwakeI18n.F("UninstSubtitleNamedFmt", _coordName);
        _txtRemoveData.Text = SubwakeI18n.T("UninstRemoveData");
        _btnCancel.Content = SubwakeI18n.T("UninstCancel");
        _btnConfirm.Content = SubwakeI18n.T("UninstConfirm");
    }

    private static string BuildXaml()
    {
        return @"<Window xmlns=""http://schemas.microsoft.com/winfx/2006/xaml/presentation""
        xmlns:x=""http://schemas.microsoft.com/winfx/2006/xaml""
        Title=""Uninstall Subwake""
        Width=""484"" Height=""348""
        WindowStartupLocation=""CenterScreen""
        WindowStyle=""None""
        AllowsTransparency=""True""
        Background=""Transparent""
        ResizeMode=""NoResize""
        UseLayoutRounding=""True""
        TextOptions.TextRenderingMode=""ClearType""
        FontFamily=""Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI"">
  <Window.Resources>
    <Style x:Key=""CloseBtn"" TargetType=""Button"">
      <Setter Property=""Width"" Value=""28""/>
      <Setter Property=""Height"" Value=""26""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#94A3B8""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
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
    <Style x:Key=""LangPillBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""25""/>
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
    <Style x:Key=""LangMenuItemBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""28""/>
      <Setter Property=""Padding"" Value=""10,0""/>
      <Setter Property=""Background"" Value=""Transparent""/>
      <Setter Property=""Foreground"" Value=""#334155""/>
      <Setter Property=""HorizontalContentAlignment"" Value=""Stretch""/>
      <Setter Property=""BorderThickness"" Value=""0""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""6"" Padding=""{TemplateBinding Padding}"">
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
    <Style x:Key=""GhostBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""38""/>
      <Setter Property=""Background"" Value=""#F1F5F9""/>
      <Setter Property=""Foreground"" Value=""#334155""/>
      <Setter Property=""FontSize"" Value=""13""/>
      <Setter Property=""FontWeight"" Value=""Medium""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""10"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#E2E8F0""/>
                <Setter Property=""Foreground"" Value=""#0F172A""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key=""DangerBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""38""/>
      <Setter Property=""Background"" Value=""#DC2626""/>
      <Setter Property=""Foreground"" Value=""#FFFFFF""/>
      <Setter Property=""FontSize"" Value=""13""/>
      <Setter Property=""FontWeight"" Value=""SemiBold""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""10"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#B91C1C""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key=""DangerCheck"" TargetType=""CheckBox"">
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""CheckBox"">
            <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Top"">
              <Border x:Name=""box"" Width=""16"" Height=""16"" CornerRadius=""4.5"" Background=""#FFFFFF"" BorderBrush=""#FCA5A5"" BorderThickness=""1.2"" VerticalAlignment=""Top"" Margin=""0,2,9,0"">
                <Path x:Name=""chk"" Data=""M1,4.8 L3.8,7.6 L9,2"" Stroke=""#FFFFFF"" StrokeThickness=""1.8"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" HorizontalAlignment=""Center"" VerticalAlignment=""Center"" Visibility=""Collapsed""/>
              </Border>
              <ContentPresenter VerticalAlignment=""Center""/>
            </StackPanel>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsChecked"" Value=""True"">
                <Setter TargetName=""box"" Property=""Background"" Value=""#DC2626""/>
                <Setter TargetName=""box"" Property=""BorderBrush"" Value=""#DC2626""/>
                <Setter TargetName=""chk"" Property=""Visibility"" Value=""Visible""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Grid Margin=""18"">
    <Border CornerRadius=""16"" Background=""#FFFFFF"" BorderBrush=""#E5E7EB"" BorderThickness=""1"">
      <Border.Effect>
        <DropShadowEffect Color=""#0F172A"" BlurRadius=""24"" ShadowDepth=""6"" Opacity=""0.16""/>
      </Border.Effect>
      <Grid x:Name=""ShellGrid"">
        <Grid.RowDefinitions>
          <RowDefinition Height=""40""/>
          <RowDefinition Height=""*""/>
        </Grid.RowDefinitions>

        <Grid x:Name=""TopBar"" Grid.Row=""0"" Background=""Transparent"">
          <StackPanel Orientation=""Horizontal"" HorizontalAlignment=""Right"" VerticalAlignment=""Center"" Margin=""0,0,10,0"">
            <Button x:Name=""BtnLanguage"" Style=""{StaticResource LangPillBtn}"">
              <StackPanel Orientation=""Horizontal"" VerticalAlignment=""Center"">
                <Viewbox Width=""12.5"" Height=""12.5"" VerticalAlignment=""Center"">
                  <Canvas Width=""16"" Height=""16"">
                    <Ellipse Canvas.Left=""1.5"" Canvas.Top=""1.5"" Width=""13"" Height=""13"" Stroke=""#64748B"" StrokeThickness=""1.3""/>
                    <Path Data=""M1.8,8 L14.2,8 M8,1.5 C5.4,4 5.4,12 8,14.5 M8,1.5 C10.6,4 10.6,12 8,14.5"" Stroke=""#64748B"" StrokeThickness=""1.15""/>
                  </Canvas>
                </Viewbox>
                <TextBlock x:Name=""TxtLanguageLabel"" FontSize=""11.3"" FontWeight=""Medium"" VerticalAlignment=""Center"" Margin=""5,0,4,0""/>
                <Path x:Name=""LangChevron"" Data=""M1,1.2 L3.5,3.8 L6,1.2"" Stroke=""#94A3B8"" StrokeThickness=""1.3"" StrokeStartLineCap=""Round"" StrokeEndLineCap=""Round"" StrokeLineJoin=""Round"" Width=""7"" Height=""4.5"" VerticalAlignment=""Center"" Margin=""0,1,0,0""/>
              </StackPanel>
            </Button>
            <Border Width=""1"" Height=""12"" Background=""#E2E8F0"" VerticalAlignment=""Center"" Margin=""4,0,6,0""/>
            <Button x:Name=""BtnClose"" Style=""{StaticResource CloseBtn}"" Content=""✕""/>
          </StackPanel>
        </Grid>

        <StackPanel Grid.Row=""1"" Margin=""30,4,30,26"">
          <TextBlock x:Name=""TxtTitle"" FontSize=""20"" FontWeight=""Bold"" Foreground=""#0F172A""/>
          <TextBlock x:Name=""TxtSubtitle"" FontSize=""12.8"" Foreground=""#64748B"" Margin=""0,6,0,20"" TextWrapping=""Wrap""/>

          <Border Background=""#FEF2F2"" BorderBrush=""#FECACA"" BorderThickness=""1"" CornerRadius=""11"" Padding=""13,11"" Margin=""0,0,0,24"">
            <CheckBox x:Name=""ChkRemoveData"" Style=""{StaticResource DangerCheck}"">
              <StackPanel>
                <TextBlock x:Name=""TxtRemoveData"" FontSize=""12.3"" FontWeight=""SemiBold"" Foreground=""#991B1B"" MaxWidth=""335"" TextWrapping=""Wrap""/>
                <TextBlock x:Name=""TxtDataPath"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""10.8"" Foreground=""#B91C1C"" Opacity=""0.75"" Margin=""0,3,0,0"" MaxWidth=""335"" TextTrimming=""CharacterEllipsis""/>
              </StackPanel>
            </CheckBox>
          </Border>

          <Grid>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width=""*""/>
              <ColumnDefinition Width=""12""/>
              <ColumnDefinition Width=""*""/>
            </Grid.ColumnDefinitions>
            <Button x:Name=""BtnCancel"" Grid.Column=""0"" Style=""{StaticResource GhostBtn}""/>
            <Button x:Name=""BtnConfirm"" Grid.Column=""2"" Style=""{StaticResource DangerBtn}""/>
          </Grid>
        </StackPanel>

        <Grid x:Name=""LangOverlay"" Grid.RowSpan=""2"" Panel.ZIndex=""50"" Visibility=""Collapsed"">
          <Border x:Name=""LangBackdrop"" Background=""#01000000""/>
          <Border HorizontalAlignment=""Right"" VerticalAlignment=""Top"" Margin=""0,38,49,0"" Width=""150"" Background=""#FFFFFF"" BorderBrush=""#E2E8F0"" BorderThickness=""1"" CornerRadius=""11"" Padding=""5"">
            <Border.Effect>
              <DropShadowEffect Color=""#0F172A"" BlurRadius=""18"" ShadowDepth=""4"" Opacity=""0.14""/>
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
