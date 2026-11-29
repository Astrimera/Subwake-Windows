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
        if (args != null)
        {
            foreach (string arg in args)
            {
                string lower = (arg ?? "").ToLowerInvariant();
                if (lower == "--silent" || lower == "/s" || lower == "-s") silent = true;
                else if (lower == "--remove-data") removeData = true;
            }
        }

        string installDir = System.IO.Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory)
            .TrimEnd(System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar);
        string dataDir = ResolveConfiguredDataDir(installDir);
        string coordName = ResolveConfiguredCoordinatorName(installDir);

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
                MessageBox.Show("Subwake 已卸载完成。", "卸载 Subwake", MessageBoxButton.OK, MessageBoxImage.Information);
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (!silent)
            {
                MessageBox.Show("卸载过程中出现错误：" + Environment.NewLine + ex.Message, "卸载 Subwake", MessageBoxButton.OK, MessageBoxImage.Error);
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
            throw new InvalidOperationException("当前目录不是有效的 Subwake 安装目录：" + installDir);
        }

        StopProcessesInDir(installDir, dataDir);
        RemoveShortcutsAndRegistry();

        string selfExe = System.IO.Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
        foreach (string dir in Directory.GetDirectories(installDir))
        {
            try { Directory.Delete(dir, true); } catch { }
        }
        foreach (string file in Directory.GetFiles(installDir))
        {
            if (string.Equals(System.IO.Path.GetFullPath(file), selfExe, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            try { File.Delete(file); } catch { }
        }

        if (removeData && !string.IsNullOrWhiteSpace(dataDir) && Directory.Exists(dataDir))
        {
            try { Directory.Delete(dataDir, true); } catch { }
            string localSubwakeProfile = System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Subwake",
                "profile");
            try { if (Directory.Exists(localSubwakeProfile)) Directory.Delete(localSubwakeProfile, true); } catch { }
        }

        ScheduleSelfDelete(selfExe, installDir);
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
                    if (pid > 0 && IsProcessInsideDir(pid, prefix) && !string.IsNullOrEmpty(baseUrl) && !string.IsNullOrEmpty(token))
                    {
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

    private static void RemoveShortcutsAndRegistry()
    {
        try
        {
            string desktopLnk = System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                "Subwake.lnk");
            if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
        }
        catch { }

        try
        {
            string startFolder = System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                "Subwake");
            if (Directory.Exists(startFolder)) Directory.Delete(startFolder, true);
        }
        catch { }

        try
        {
            using (RegistryKey runKey = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
            {
                if (runKey != null && runKey.GetValue("Subwake") != null)
                {
                    runKey.DeleteValue("Subwake", false);
                }
            }
        }
        catch { }

        try
        {
            Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false);
        }
        catch { }
    }

    private static void ScheduleSelfDelete(string selfExe, string installDir)
    {
        try
        {
            string cmd = string.Format(
                "/C ping 127.0.0.1 -n 3 > nul & del /F /Q \"{0}\" & rmdir /S /Q \"{1}\"",
                selfExe,
                installDir);
            Process.Start(new ProcessStartInfo("cmd.exe", cmd)
            {
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                UseShellExecute = false,
                WorkingDirectory = System.IO.Path.GetTempPath()
            });
        }
        catch { }
    }
}

internal sealed class UninstallWindow
{
    public Window Window { get; private set; }
    public bool Confirmed { get; private set; }
    public bool RemoveUserData { get; private set; }

    public UninstallWindow(string installDir, string dataDir, string coordName)
    {
        Window = (Window)XamlReader.Parse(BuildXaml());

        var txtCoord = (TextBlock)Window.FindName("TxtCoord");
        var txtInstall = (TextBlock)Window.FindName("TxtInstall");
        var txtData = (TextBlock)Window.FindName("TxtData");
        var chkRemove = (CheckBox)Window.FindName("ChkRemoveData");
        var btnClose = (Button)Window.FindName("BtnClose");
        var btnCancel = (Button)Window.FindName("BtnCancel");
        var btnConfirm = (Button)Window.FindName("BtnConfirm");
        var topBar = (UIElement)Window.FindName("TopBar");

        txtCoord.Text = string.IsNullOrEmpty(coordName) ? "Subwake" : coordName;
        txtInstall.Text = installDir;
        txtData.Text = dataDir;

        var shellGrid = (Grid)Window.FindName("ShellGrid");
        if (shellGrid != null)
        {
            shellGrid.SizeChanged += delegate
            {
                shellGrid.Clip = new System.Windows.Media.RectangleGeometry(
                    new Rect(0, 0, shellGrid.ActualWidth, shellGrid.ActualHeight),
                    15.5,
                    15.5);
            };
        }

        topBar.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs e)
        {
            if (e.LeftButton == MouseButtonState.Pressed) { try { Window.DragMove(); } catch { } }
        };
        btnClose.Click += delegate { Confirmed = false; Window.Close(); };
        btnCancel.Click += delegate { Confirmed = false; Window.Close(); };
        btnConfirm.Click += delegate
        {
            RemoveUserData = chkRemove.IsChecked == true;
            Confirmed = true;
            Window.Close();
        };
    }

    private static string BuildXaml()
    {
        return @"<Window xmlns=""http://schemas.microsoft.com/winfx/2006/xaml/presentation""
        xmlns:x=""http://schemas.microsoft.com/winfx/2006/xaml""
        Title=""卸载 Subwake""
        Width=""540"" Height=""390""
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
      <Setter Property=""Foreground"" Value=""#8E95A8""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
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
    <Style x:Key=""GhostBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""35""/>
      <Setter Property=""Padding"" Value=""16,0""/>
      <Setter Property=""Background"" Value=""#191D28""/>
      <Setter Property=""Foreground"" Value=""#C5CBD9""/>
      <Setter Property=""BorderBrush"" Value=""#262C3D""/>
      <Setter Property=""FontSize"" Value=""12.5""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" BorderBrush=""{TemplateBinding BorderBrush}"" BorderThickness=""1"" CornerRadius=""9"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#232838""/>
                <Setter Property=""Foreground"" Value=""#FFFFFF""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key=""DangerBtn"" TargetType=""Button"">
      <Setter Property=""Height"" Value=""35""/>
      <Setter Property=""Padding"" Value=""18,0""/>
      <Setter Property=""Background"" Value=""#DC2626""/>
      <Setter Property=""Foreground"" Value=""White""/>
      <Setter Property=""FontSize"" Value=""12.5""/>
      <Setter Property=""FontWeight"" Value=""Bold""/>
      <Setter Property=""Cursor"" Value=""Hand""/>
      <Setter Property=""Template"">
        <Setter.Value>
          <ControlTemplate TargetType=""Button"">
            <Border x:Name=""bd"" Background=""{TemplateBinding Background}"" CornerRadius=""9"" Padding=""{TemplateBinding Padding}"">
              <ContentPresenter HorizontalAlignment=""Center"" VerticalAlignment=""Center""/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property=""IsMouseOver"" Value=""True"">
                <Setter TargetName=""bd"" Property=""Background"" Value=""#EF4444""/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Grid Margin=""16"">
    <Border CornerRadius=""16"" Background=""#13151C"" BorderBrush=""#252B3B"" BorderThickness=""1"">
      <Border.Effect>
        <DropShadowEffect Color=""#000000"" BlurRadius=""24"" ShadowDepth=""6"" Opacity=""0.65""/>
      </Border.Effect>
      <Grid x:Name=""ShellGrid"">
        <Grid.RowDefinitions>
          <RowDefinition Height=""42""/>
          <RowDefinition Height=""*""/>
          <RowDefinition Height=""64""/>
        </Grid.RowDefinitions>

        <Grid x:Name=""TopBar"" Grid.Row=""0"" Background=""Transparent"">
          <TextBlock Text=""Subwake 卸载向导"" FontSize=""12"" Foreground=""#7C849A"" VerticalAlignment=""Center"" Margin=""24,0,0,0""/>
          <Button x:Name=""BtnClose"" Style=""{StaticResource CloseBtn}"" Content=""✕"" HorizontalAlignment=""Right"" Margin=""0,0,12,0""/>
        </Grid>

        <StackPanel Grid.Row=""1"" Margin=""26,4,26,10"">
          <TextBlock Text=""确定要卸载 Subwake 吗？"" FontSize=""19"" FontWeight=""Bold"" Foreground=""#F4F6FB""/>
          <TextBlock Text=""将停止正在运行的本地服务并清理程序文件与快捷方式。"" FontSize=""12.5"" Foreground=""#8E95A8"" Margin=""0,5,0,16""/>

          <Border Background=""#171A24"" BorderBrush=""#222736"" BorderThickness=""1"" CornerRadius=""12"" Padding=""14,12"" Margin=""0,0,0,14"">
            <StackPanel>
              <Grid Margin=""0,0,0,8"">
                <TextBlock Text=""当前总控"" FontSize=""11.5"" Foreground=""#7C849A""/>
                <TextBlock x:Name=""TxtCoord"" FontSize=""12.5"" FontWeight=""SemiBold"" Foreground=""#34E0A1"" HorizontalAlignment=""Right""/>
              </Grid>
              <Border Height=""1"" Background=""#14FFFFFF"" Margin=""0,0,0,8""/>
              <Grid>
                <Grid.ColumnDefinitions>
                  <ColumnDefinition Width=""72""/>
                  <ColumnDefinition Width=""*""/>
                </Grid.ColumnDefinitions>
                <TextBlock Text=""安装目录"" FontSize=""11.5"" Foreground=""#7C849A""/>
                <TextBlock x:Name=""TxtInstall"" Grid.Column=""1"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""11.5"" Foreground=""#DCE2EE"" TextAlignment=""Right"" TextTrimming=""CharacterEllipsis""/>
              </Grid>
            </StackPanel>
          </Border>

          <Border Background=""#1F151A"" BorderBrush=""#44F87171"" BorderThickness=""1"" CornerRadius=""11"" Padding=""13,10"">
            <CheckBox x:Name=""ChkRemoveData"" Foreground=""#FCA5A5"" Cursor=""Hand"">
              <StackPanel Margin=""4,0,0,0"">
                <TextBlock Text=""同时删除本地历史对话、数据库与配置"" FontSize=""12.5"" FontWeight=""SemiBold"" Foreground=""#FCA5A5""/>
                <TextBlock x:Name=""TxtData"" FontFamily=""Consolas, Microsoft YaHei UI"" FontSize=""10.8"" Foreground=""#A9767D"" Margin=""0,2,0,0"" TextTrimming=""CharacterEllipsis""/>
              </StackPanel>
            </CheckBox>
          </Border>
        </StackPanel>

        <Border Grid.Row=""2"" Background=""#101219"" BorderBrush=""#18FFFFFF"" BorderThickness=""0,1,0,0"" Padding=""26,0"">
          <StackPanel Orientation=""Horizontal"" HorizontalAlignment=""Right"" VerticalAlignment=""Center"">
            <Button x:Name=""BtnCancel"" Style=""{StaticResource GhostBtn}"" Content=""取消"" Margin=""0,0,10,0""/>
            <Button x:Name=""BtnConfirm"" Style=""{StaticResource DangerBtn}"" Content=""确认卸载""/>
          </StackPanel>
        </Border>
      </Grid>
    </Border>
  </Grid>
</Window>";
    }
}
