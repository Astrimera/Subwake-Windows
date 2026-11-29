using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

internal static class Backend
{
    private static async Task Pump(Stream source, Stream destination)
    {
        byte[] buffer = new byte[16384];
        int count;
        while ((count = await source.ReadAsync(buffer, 0, buffer.Length)) != 0)
        {
            await destination.WriteAsync(buffer, 0, count);
            await destination.FlushAsync();
        }
    }

    private static string Quote(string argument)
    {
        StringBuilder result = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char value in argument)
        {
            if (value == '\\') { backslashes++; continue; }
            if (value == '"') result.Append('\\', backslashes * 2 + 1);
            else result.Append('\\', backslashes);
            result.Append(value);
            backslashes = 0;
        }
        result.Append('\\', backslashes * 2);
        return result.Append('"').ToString();
    }

    private static int Main(string[] arguments)
    {
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        string root = Directory.GetParent(directory.TrimEnd(Path.DirectorySeparatorChar)).FullName;
        string native = Path.Combine(root, "codex-rs", "target", "debug", "codex.exe");
        string supervisor = Path.Combine(Path.GetDirectoryName(native), "codey-runtime.exe");
        string runtime = Environment.GetEnvironmentVariable("CODEY_RUNTIME_DIR");
        if (String.IsNullOrWhiteSpace(runtime)) runtime = Path.Combine(directory, "runtime");
        bool appServer = arguments.Contains("app-server");
        // Desktop preflight reads a single config document with stdin already closed.
        bool oneShot = arguments.Any(value => value == "--print-startup-config" || value == "--help" ||
            value == "-h" || value == "--version" || value == "-V");
        bool supervise = appServer && !oneShot;
        ProcessStartInfo start = new ProcessStartInfo(supervise ? supervisor : native);
        string[] childArguments = arguments;
        if (appServer)
        {
            childArguments = arguments
                .Concat(new[] { "-c", "features.multi_agent_v2={enabled=true,non_code_mode_only=false}", "-c", "features.step_model_switching=true" })
                .ToArray();
        }
        if (supervise)
            childArguments = new[] { "--native", native, "--runtime", runtime, "--" }.Concat(childArguments).ToArray();
        start.Arguments = String.Join(" ", childArguments.Select(Quote));
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.EnvironmentVariables["CODEY_RUNTIME_DIR"] = runtime;
        start.EnvironmentVariables["CODEY_AGENT_DIR"] = Path.Combine(directory, "agents");
        start.EnvironmentVariables["PATH"] = Path.GetDirectoryName(native) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        try
        {
            using (Process process = Process.Start(start))
            {
                Task input = Pump(Console.OpenStandardInput(), process.StandardInput.BaseStream).ContinueWith(task => { try { process.StandardInput.Close(); } catch (IOException) { } });
                Task output = Pump(process.StandardOutput.BaseStream, Console.OpenStandardOutput());
                Task error = Pump(process.StandardError.BaseStream, Console.OpenStandardError());
                process.WaitForExit();
                Task.WaitAll(output, error);
                return process.ExitCode;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Subwake backend failed: " + error.Message);
            return 1;
        }
    }
}
