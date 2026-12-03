using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

// Only the installed desktop can acknowledge preparation. A challenge also
// authenticates the request against the backend's current connection token.
internal sealed class RestartPipe : IDisposable
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);

    private NamedPipeClientStream pipe;
    private StreamReader reader;
    private StreamWriter writer;
    internal Process Desktop { get; private set; }

    internal static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    internal static string ReadLine(TextReader source, int timeout)
    {
        // Console.In wraps a synchronized reader whose async method can block inline.
        var line = Task.Run(() => source.ReadLine());
        if (!line.Wait(timeout)) throw new IOException("Restart handshake timed out.");
        return line.Result;
    }

    internal RestartPipe(string desktopExe, string dataDir, int backendPid, string id, string token)
    {
        try
        {
            pipe = new NamedPipeClientStream(".", Name(dataDir), PipeDirection.InOut);
            pipe.Connect(3000);
            uint pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid))
                throw new IOException("Cannot identify the running desktop.");
            Desktop = AgentRestart.OpenExpectedProcess(checked((int)pid), desktopExe);
            reader = new StreamReader(pipe, Encoding.UTF8, false, 1024, true);
            writer = new StreamWriter(pipe, new UTF8Encoding(false), 1024, true) { AutoFlush = true, NewLine = "\n" };
            string nonce = ReadLine(reader, 5000);
            if (nonce == null || !System.Text.RegularExpressions.Regex.IsMatch(nonce, @"\A[a-f0-9]{64}\z"))
                throw new IOException("Invalid desktop handshake.");
            string proof;
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(token)))
                proof = Hex(hmac.ComputeHash(Encoding.UTF8.GetBytes(nonce + "/" + backendPid + "/" + id)));
            writer.WriteLine(backendPid + " " + id + " " + proof);
            if (ReadLine(reader, 5000) != "READY") throw new IOException("Desktop is already closing or busy.");
        }
        catch { Dispose(); throw; }
    }

    private static string Name(string dataDir)
    {
        string key = Path.GetFullPath(dataDir).TrimEnd('\\').ToLowerInvariant();
        using (var hash = SHA256.Create())
            return "Subwake.AgentRestart.v1." + Hex(hash.ComputeHash(Encoding.UTF8.GetBytes(key)));
    }

    internal static bool WaitForNewDesktop(string dataDir, string desktopExe, int expectedPid)
    {
        try
        {
            using (var process = AgentRestart.OpenExpectedProcess(expectedPid, desktopExe))
            using (var check = new NamedPipeClientStream(".", Name(dataDir), PipeDirection.InOut))
            {
                check.Connect(15000);
                uint pid;
                return !process.HasExited && GetNamedPipeServerProcessId(check.SafePipeHandle.DangerousGetHandle(), out pid)
                    && pid == expectedPid;
            }
        }
        catch (Exception) { return false; }
    }

    internal void Commit() { writer.WriteLine("COMMIT"); }

    public void Dispose()
    {
        if (writer != null) writer.Dispose();
        if (reader != null) reader.Dispose();
        if (pipe != null) pipe.Dispose();
        if (Desktop != null) Desktop.Dispose();
    }
}
