using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Web.Script.Serialization;

internal static class CoordinatorService
{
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
