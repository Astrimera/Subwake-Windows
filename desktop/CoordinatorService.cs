using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Web.Script.Serialization;

internal static class CoordinatorService
{
    internal static string ResolveV1DataDir()
    {
        string configured = Environment.GetEnvironmentVariable("CODEY_DATA_DIR");
        if (!string.IsNullOrEmpty(configured) && configured.Trim().Length > 0)
        {
            return configured.Trim();
        }
        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "CodeY",
            "backend-v1");
    }

    internal static string ResolveV1BackendExe(string root)
    {
        string envExe = Environment.GetEnvironmentVariable("CODEY_BACKEND_EXE");
        var candidates = new List<string>();
        if (!string.IsNullOrEmpty(envExe) && envExe.Trim().Length > 0)
        {
            candidates.Add(envExe.Trim());
        }
        if (!string.IsNullOrEmpty(root))
        {
            candidates.Add(Path.Combine(root, "backend", "target", "release", "codey-backend.exe"));
            candidates.Add(Path.Combine(root, "desktop", "codey-backend.exe"));
            candidates.Add(Path.Combine(root, "backend", "target", "debug", "codey-backend.exe"));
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
            // IMPORTANT: Do NOT set an Origin header; codey-backend rejects API requests with Origin.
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

    internal static string EnsureV1Backend(string root, string dataDir)
    {
        if (string.IsNullOrEmpty(dataDir) || dataDir.Trim().Length == 0)
        {
            dataDir = ResolveV1DataDir();
        }
        string healthy = ReadV1Health(dataDir);
        if (healthy != null) return healthy;

        string backendExe = ResolveV1BackendExe(root);
        if (string.IsNullOrEmpty(backendExe))
        {
            throw new FileNotFoundException(
                "Required CodeY v1 backend executable (codey-backend.exe) is missing.",
                Path.Combine(root, "backend", "target", "release", "codey-backend.exe"));
        }

        Directory.CreateDirectory(dataDir);
        var start = new ProcessStartInfo(backendExe);
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = root;
        start.Arguments = "--data-dir \"" + dataDir + "\"";
        start.EnvironmentVariables["CODEY_DATA_DIR"] = dataDir;
        ApplyWindowsSystemProxyIfUnset(start);

        using (Process process = Process.Start(start))
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(30);
            while (DateTime.UtcNow < deadline)
            {
                healthy = ReadV1Health(dataDir);
                if (healthy != null) return healthy;
                if (process.HasExited && process.ExitCode != 0)
                {
                    // Re-check once in case another instance won the data-dir lock and became ready
                    healthy = ReadV1Health(dataDir);
                    if (healthy != null) return healthy;
                    break;
                }
                Thread.Sleep(200);
            }
        }
        throw new IOException("CodeY v1 backend could not start within 30s. Data directory: " + dataDir);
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
            }
        }
        catch
        {
            // Ignore proxy discovery errors
        }
    }

    private static string ReadAddress(string runtime)
    {
        try
        {
            string text = File.ReadAllText(Path.Combine(runtime, "connection.json"));
            var settings = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
            if (!settings.ContainsKey("runtimeKind") || !Object.Equals("rust", settings["runtimeKind"])) return null;
            Uri address = new Uri((string)settings["url"]);
            if (address.Scheme != "http" || address.Host != "127.0.0.1" || address.Fragment.Length < 2)
                return null;
            var request = (HttpWebRequest)WebRequest.Create(new Uri(address, "/api/health"));
            request.Proxy = null;
            request.Timeout = 800;
            request.Headers["Authorization"] = "Bearer " + address.Fragment.Substring(1);
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var status = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                return (string)status["runtime"] == "running" ? address.AbsoluteUri : null;
            }
        }
        catch (IOException) { return null; }
        catch (WebException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (FormatException) { return null; }
        catch (KeyNotFoundException) { return null; }
    }

    internal static string StartupModel(string address)
    {
        try
        {
            Uri server = new Uri(address);
            var request = (HttpWebRequest)WebRequest.Create(new Uri(server, "/api/model-connections"));
            request.Proxy = null;
            request.Timeout = 3000;
            request.Headers["Authorization"] = "Bearer " + server.Fragment.Substring(1);
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var status = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                if (status.ContainsKey("openai") && Object.Equals(true, status["openai"]))
                    return "native";
                var models = status.ContainsKey("models") ? status["models"] as System.Collections.IEnumerable : null;
                if (models != null)
                {
                    foreach (object model in models)
                    {
                        var entry = model as Dictionary<string, object>;
                        if (entry != null && entry.ContainsKey("id"))
                            return entry["id"] as string ?? "";
                    }
                }
            }
        }
        catch (IOException) { }
        catch (WebException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (FormatException) { }
        return "";
    }

    internal static string Ensure(string root, string runtime, string home)
    {
        string desktop = Path.Combine(root, "desktop");
        string address = ReadAddress(runtime);
        if (address != null) return address;
        Directory.CreateDirectory(runtime);
        string native = Path.Combine(root, "codex-rs", "target", "debug", "codex.exe");
        var start = new ProcessStartInfo(Path.Combine(Path.GetDirectoryName(native), "codey-runtime.exe"));
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = root;
        start.Arguments = "--standalone --native \"" + native +
            "\" --runtime \"" + runtime + "\" -- app-server -c \"features.multi_agent_v2={enabled=true,non_code_mode_only=false}\"" +
            " -c features.code_mode=true -c features.step_model_switching=true -c agents.max_depth=2";
        if (home != null) start.EnvironmentVariables["CODEX_HOME"] = home;
        start.EnvironmentVariables["CODEY_RUNTIME_DIR"] = runtime;
        start.EnvironmentVariables["CODEY_AGENT_DIR"] = Path.Combine(desktop, "agents");
        start.EnvironmentVariables["PATH"] = Path.GetDirectoryName(native) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        using (Process process = Process.Start(start))
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(60);
            while (DateTime.UtcNow < deadline)
            {
                address = ReadAddress(runtime);
                if (address != null) return address;
                if (process.HasExited && process.ExitCode != 0) break;
                Thread.Sleep(200);
            }
        }
        throw new IOException("CodeY coordinator could not start. Check " + Path.Combine(runtime, "service.log"));
    }
}
