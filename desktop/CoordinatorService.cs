using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class SubwakeInstallConfig
{
    internal string CoordinatorName;
    internal long ConfiguredAt;
    internal string DataDir;
}

internal static class CoordinatorService
{
    internal static SubwakeInstallConfig ReadInstallConfig(string root)
    {
        if (string.IsNullOrEmpty(root)) return null;
        try
        {
            string cfgPath = Path.Combine(root, "install-config.json");
            if (!File.Exists(cfgPath)) return null;
            string text = File.ReadAllText(cfgPath, Encoding.UTF8);
            var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
            if (map == null) return null;
            var cfg = new SubwakeInstallConfig();
            object rawName;
            if ((map.TryGetValue("coordinator_name", out rawName) || map.TryGetValue("name", out rawName))
                && rawName is string)
            {
                string trimmed = ((string)rawName).Trim();
                if (trimmed.Length > 0) cfg.CoordinatorName = trimmed;
            }
            object rawTs;
            if (map.TryGetValue("configured_at", out rawTs) && rawTs != null)
            {
                try { cfg.ConfiguredAt = Convert.ToInt64(rawTs); } catch { }
            }
            object rawData;
            if (map.TryGetValue("data_dir", out rawData) && rawData is string)
            {
                string trimmed = ((string)rawData).Trim();
                if (trimmed.Length > 0) cfg.DataDir = trimmed;
            }
            return cfg;
        }
        catch
        {
            return null;
        }
    }

    internal static string ResolveV1DataDir(string root = null)
    {
        string configured = Environment.GetEnvironmentVariable("SUBWAKE_DATA_DIR");
        if (string.IsNullOrWhiteSpace(configured)) configured = Environment.GetEnvironmentVariable("CODEY_DATA_DIR");
        if (!string.IsNullOrEmpty(configured) && configured.Trim().Length > 0)
        {
            return configured.Trim();
        }
        SubwakeInstallConfig installCfg = ReadInstallConfig(root);
        if (installCfg != null && !string.IsNullOrEmpty(installCfg.DataDir))
        {
            return installCfg.DataDir;
        }
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string current = Path.Combine(localAppData, "Subwake", "backend-v1");
        string legacy = Path.Combine(localAppData, "CodeY", "backend-v1");
        foreach (string dir in new[] { current, legacy })
            if (File.Exists(Path.Combine(dir, "subwake.sqlite3")) || File.Exists(Path.Combine(dir, "codey.sqlite3")))
                return dir;
        return current;
    }

    internal static string ResolveV1BackendExe(string root)
    {
        var candidates = new List<string>();
        string envExe = Environment.GetEnvironmentVariable("SUBWAKE_BACKEND_EXE");
        if (!string.IsNullOrEmpty(envExe) && envExe.Trim().Length > 0)
        {
            candidates.Add(envExe.Trim());
        }
        if (!string.IsNullOrEmpty(root))
        {
            candidates.Add(Path.Combine(root, "backend", "subwake-backend.exe"));
            candidates.Add(Path.Combine(root, "backend", "target", "release", "subwake-backend.exe"));
            candidates.Add(Path.Combine(root, "desktop", "subwake-backend.exe"));
            candidates.Add(Path.Combine(root, "backend", "target", "debug", "subwake-backend.exe"));
        }
        foreach (string candidate in candidates)
        {
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }
        return null;
    }

    private static string ReadV1Health(string dataDir)
    {
        try
        {
            string connPath = Path.Combine(dataDir, "connection-v1.json");
            if (!File.Exists(connPath)) return null;
            string text = File.ReadAllText(connPath);
            var settings = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
            if (settings == null) return null;
            if (!settings.ContainsKey("api_version") || Convert.ToInt32(settings["api_version"]) != 1)
                return null;
            string baseUrl = settings.ContainsKey("base_url") ? settings["base_url"] as string : null;
            string token = settings.ContainsKey("token") ? settings["token"] as string : null;
            if (string.IsNullOrEmpty(baseUrl) || string.IsNullOrEmpty(token))
                return null;
            Uri parsed;
            if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out parsed))
                return null;
            if (parsed.Scheme != Uri.UriSchemeHttp
                || parsed.Host != "127.0.0.1"
                || parsed.Port <= 0
                || parsed.Port > 65535
                || !string.IsNullOrEmpty(parsed.UserInfo)
                || !string.IsNullOrEmpty(parsed.Query)
                || !string.IsNullOrEmpty(parsed.Fragment)
                || parsed.AbsolutePath.TrimEnd('/') != "/api/v1")
            {
                return null;
            }

            string normalizedBase = baseUrl.TrimEnd('/');
            var request = (HttpWebRequest)WebRequest.Create(normalizedBase + "/health");
            request.Method = "GET";
            request.Proxy = null;
            request.Timeout = 1000;
            request.Accept = "application/json";
            // IMPORTANT: Do NOT set an Origin header; subwake-backend rejects API requests with Origin.
            request.Headers["Authorization"] = "Bearer " + token;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var status = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                if (status != null
                    && status.ContainsKey("status")
                    && Object.Equals("ready", status["status"]))
                {
                    return normalizedBase;
                }
            }
            return null;
        }
        catch (IOException) { return null; }
        catch (WebException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (FormatException) { return null; }
        catch (KeyNotFoundException) { return null; }
        catch (InvalidCastException) { return null; }
        catch (OverflowException) { return null; }
    }

    internal static string EnsureV1Backend(string root, string dataDir, string restartRequestId = null)
    {
        if (string.IsNullOrEmpty(dataDir) || dataDir.Trim().Length == 0)
        {
            dataDir = ResolveV1DataDir(root);
        }
        string healthy = ReadV1Health(dataDir);
        if (healthy != null) return healthy;

        string backendExe = ResolveV1BackendExe(root);
        if (string.IsNullOrEmpty(backendExe))
        {
            throw new FileNotFoundException(
                "Required Subwake backend executable (subwake-backend.exe) is missing.",
                Path.Combine(root, "backend", "subwake-backend.exe"));
        }

        Directory.CreateDirectory(dataDir);
        SubwakeInstallConfig installCfg = ReadInstallConfig(root);
        var start = new ProcessStartInfo(backendExe);
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = root;
        start.Arguments = "--data-dir \"" + dataDir + "\"";
        start.EnvironmentVariables["SUBWAKE_DATA_DIR"] = dataDir;
        if (restartRequestId != null) start.EnvironmentVariables["SUBWAKE_RESTART_REQUEST_ID"] = restartRequestId;
        else start.EnvironmentVariables.Remove("SUBWAKE_RESTART_REQUEST_ID");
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
        ApplyWindowsSystemProxyIfUnset(start);

        using (Process process = Process.Start(start))
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(30);
            while (DateTime.UtcNow < deadline)
            {
                healthy = ReadV1Health(dataDir);
                if (healthy != null) return healthy;
                if (process.HasExited && (restartRequestId != null || process.ExitCode != 0))
                {
                    healthy = ReadV1Health(dataDir);
                    if (healthy != null) return healthy;
                    break;
                }
                Thread.Sleep(200);
            }
            if (restartRequestId != null && !process.HasExited)
            {
                process.Kill();
                if (!process.WaitForExit(10000)) throw new IOException("Replacement backend did not stop.");
            }
        }
        if (File.Exists(Path.Combine(dataDir, "codey.sqlite3")) && File.Exists(Path.Combine(dataDir, "subwake.sqlite3"))
            && !File.Exists(Path.Combine(dataDir, "database-choice.txt")))
            throw new IOException("Both databases exist. Check database-choice.txt in " + dataDir
                + ". Select the database to open by writing codey.sqlite3 or subwake.sqlite3 to that file in UTF-8.");
        throw new IOException("Subwake backend could not start within 30s. Data directory: " + dataDir);
    }

    private static void ApplyWindowsSystemProxyIfUnset(ProcessStartInfo start)
    {
        try
        {
            string existingHttps = Environment.GetEnvironmentVariable("HTTPS_PROXY");
            string existingHttp = Environment.GetEnvironmentVariable("HTTP_PROXY");
            if (!string.IsNullOrWhiteSpace(existingHttps) || !string.IsNullOrWhiteSpace(existingHttp))
            {
                if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("NO_PROXY")))
                {
                    start.EnvironmentVariables["NO_PROXY"] = "127.0.0.1,localhost,::1";
                }
                return;
            }
            using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Internet Settings"))
            {
                if (key == null) return;
                object enabledObj = key.GetValue("ProxyEnable");
                int enabled = enabledObj != null ? Convert.ToInt32(enabledObj) : 0;
                if (enabled == 0) return;
                string rawServer = key.GetValue("ProxyServer") as string;
                if (string.IsNullOrWhiteSpace(rawServer)) return;
                string chosen = rawServer.Trim();
                if (chosen.Contains("="))
                {
                    string httpsPart = null;
                    string httpPart = null;
                    foreach (string seg in chosen.Split(';'))
                    {
                        string trimmed = seg.Trim();
                        if (trimmed.StartsWith("https=", StringComparison.OrdinalIgnoreCase))
                            httpsPart = trimmed.Substring(6).Trim();
                        else if (trimmed.StartsWith("http=", StringComparison.OrdinalIgnoreCase))
                            httpPart = trimmed.Substring(5).Trim();
                    }
                    chosen = !string.IsNullOrWhiteSpace(httpsPart) ? httpsPart : httpPart;
                }
                if (string.IsNullOrWhiteSpace(chosen)) return;
                string proxyUrl = chosen.Contains("://") ? chosen : ("http://" + chosen);
                start.EnvironmentVariables["HTTP_PROXY"] = proxyUrl;
                start.EnvironmentVariables["HTTPS_PROXY"] = proxyUrl;
                start.EnvironmentVariables["NO_PROXY"] = "127.0.0.1,localhost,::1";
                start.EnvironmentVariables["SUBWAKE_LAUNCHER_SYSTEM_PROXY"] = "1";
            }
        }
        catch
        {
            // Ignore proxy discovery errors
        }
    }
}
