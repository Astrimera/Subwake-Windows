using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class AgentRestart
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(
        IntPtr process, uint flags, StringBuilder path, ref int length);

    internal static Process OpenExpectedProcess(int pid, string executable)
    {
        Process process = Process.GetProcessById(pid);
        try
        {
            // The new desktop's loader may not have populated MainModule yet.
            // Check the image on the same handle that pins the PID through shutdown.
            IntPtr handle = process.Handle;
            var image = new StringBuilder(32768);
            int length = image.Capacity;
            if (handle == IntPtr.Zero || process.HasExited ||
                !QueryFullProcessImageName(handle, 0, image, ref length) ||
                !String.Equals(image.ToString(), executable, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Unexpected process for the selected installation.");
            return process;
        }
        catch { process.Dispose(); throw; }
    }

    internal static int Run(string[] args)
    {
        try
        {
            int pid;
            if ((args.Length != 3 && args.Length != 4) || !Int32.TryParse(args[1], out pid) || pid <= 0 ||
                !Regex.IsMatch(args[2], @"\A[a-f0-9]{32}\z"))
                throw new IOException("Invalid restart arguments.");
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string dataDir = Path.GetFullPath(CoordinatorService.ResolveV1DataDir(root));
            string backend = Path.Combine(root, "backend", "subwake-backend.exe");
            string desktop = Path.Combine(root, "app", "SubwakeApp.exe");
            if (!File.Exists(Path.Combine(root, "install-config.json")) || !File.Exists(desktop))
                throw new IOException("Restart requires the installed desktop.");
            string connection = Path.Combine(dataDir, "connection-v1.json");
            var json = new JavaScriptSerializer();
            var info = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(connection));
            if (Convert.ToInt32(info["pid"]) != pid || String.IsNullOrEmpty(info["token"] as string))
                throw new IOException("Restart requires the current backend.");
            Environment.SetEnvironmentVariable("SUBWAKE_BACKEND_EXE", backend);
            Environment.SetEnvironmentVariable("SUBWAKE_DATA_DIR", dataDir);
            Environment.SetEnvironmentVariable("SUBWAKE_RESTART_REQUEST_ID", null);
            // One installer can be shared by multiple profiles. Serialize at the binary.
            using (var guard = new FileStream(backend + ".restart.lock", FileMode.OpenOrCreate,
                FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose))
            using (var old = OpenExpectedProcess(pid, backend))
            using (var ui = new RestartPipe(desktop, dataDir, pid, args[2], (string)info["token"]))
            {
                string staged = null;
                string hash = null;
                try
                {
                    if (args.Length == 4)
                    {
                        if (!Path.IsPathRooted(args[3]) || !String.Equals(Path.GetExtension(args[3]), ".exe", StringComparison.OrdinalIgnoreCase))
                            throw new IOException("Replacement backend must be an absolute executable path.");
                        staged = backend + "." + Guid.NewGuid().ToString("N") + ".staged.exe";
                        hash = Stage(args[3], staged);
                    }
                    Console.WriteLine(hash == null ? "READY" : "READY " + hash);
                    Console.Out.Flush();
                    if (RestartPipe.ReadLine(Console.In, 60000) != "COMMIT") return 2;
                    // The durable handoff is committed. A desktop which disappears
                    // at this point must not prevent the backend coming back.
                    try { ui.Commit(); } catch (IOException) {}
                    bool forced = !old.WaitForExit(60000);
                    if (forced)
                    {
                        try { old.Kill(); } catch (InvalidOperationException) { if (!old.HasExited) throw; }
                        old.WaitForExit();
                    }
                    bool closed = ui.Desktop.WaitForExit(15000);
                    Relaunch(root, dataDir, args[2], backend, desktop, staged, hash, closed, forced);
                }
                finally { if (staged != null && File.Exists(staged)) File.Delete(staged); }
            }
            return 0;
        }
        catch (Exception error)
        {
            // The caller may already have exited after COMMIT.
            try { Console.WriteLine("ERROR " + error.GetType().Name + ": " + error.Message.Replace('\r', ' ').Replace('\n', ' ')); }
            catch (IOException) {}
            return 1;
        }
    }

    private static string Stage(string source, string destination)
    {
        using (var input = File.OpenRead(source))
        using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
        {
            using (var reader = new BinaryReader(input, Encoding.UTF8, true))
            {
                if (input.Length < 64 || reader.ReadUInt16() != 0x5a4d)
                    throw new IOException("Replacement is not a Windows executable.");
                input.Position = 60;
                var header = reader.ReadUInt32();
                if (header > input.Length - 24) throw new IOException("Replacement PE header is invalid.");
                input.Position = header;
                if (reader.ReadUInt32() != 0x4550 || reader.ReadUInt16() != 0x8664)
                    throw new IOException("Replacement must be a Windows x64 executable.");
            }
            input.Position = 0;
            input.CopyTo(output);
            output.Flush(true);
            output.Position = 0;
            using (var digest = SHA256.Create()) return RestartPipe.Hex(digest.ComputeHash(output));
        }
    }

    private static void Relaunch(string root, string dataDir, string id, string backend, string desktop,
        string staged, string digest, bool desktopClosed, bool forced)
    {
        string previous = backend + "." + id + ".previous";
        string receipt = Path.Combine(dataDir, "agent-restart-" + id + ".json");
        WriteReceipt(receipt, id, "starting", false, forced);
        string result = desktopClosed ? "restarted" : "desktop_exit_unconfirmed";
        bool replaced = false;
        if (desktopClosed && staged != null)
        {
            try
            {
                using (var locked = File.OpenRead(staged))
                {
                    if (!Matches(locked, digest) || !RestartCandidate.SupportsHandoff(staged))
                        throw new IOException("Replacement does not implement the approved restart protocol.");
                }
                File.Replace(staged, backend, previous);
                replaced = true;
            }
            catch (IOException) { result = "update_failed"; }
            catch (UnauthorizedAccessException) { result = "update_failed"; }
        }
        try
        {
            using (var locked = File.OpenRead(backend))
            {
                if (replaced && !Matches(locked, digest)) throw new IOException("Replacement digest changed.");
                CoordinatorService.EnsureV1Backend(root, dataDir, id);
            }
        }
        catch
        {
            if (!replaced) throw;
            File.Replace(previous, backend, null);
            result = "rolled_back";
            CoordinatorService.EnsureV1Backend(root, dataDir, id);
        }
        bool ready = false;
        if (desktopClosed)
        {
            try { ready = RestartPipe.WaitForNewDesktop(dataDir, desktop, Launcher.LaunchDesktop()); }
            catch (Exception) { ready = false; }
            if (!ready && result == "restarted") result = "desktop_start_unconfirmed";
        }
        WriteReceipt(receipt, id, result, ready, forced);
        if (File.Exists(previous)) File.Delete(previous);
    }

    private static bool Matches(Stream bytes, string expected)
    {
        using (var digest = SHA256.Create()) return RestartPipe.Hex(digest.ComputeHash(bytes)) == expected;
    }

    private static void WriteReceipt(string receipt, string id, string result, bool ready, bool forced)
    {
        string tmp = receipt + "." + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllText(tmp, new JavaScriptSerializer().Serialize(new {
                request_id = id, result = result, desktop_ready = ready, forced_backend_exit = forced
            }), new UTF8Encoding(false));
            // The restarted backend polls this path while waiting for the final
            // receipt. A short-lived reader can prevent ReplaceFile on Windows.
            // Retain the old complete receipt until the atomic swap succeeds.
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    if (File.Exists(receipt)) File.Replace(tmp, receipt, null);
                    else File.Move(tmp, receipt);
                    break;
                }
                catch (IOException error)
                {
                    int code = error.HResult & 0xffff;
                    const int sharingViolation = 32, lockViolation = 33, unableToRemoveReplaced = 1175;
                    if ((code != sharingViolation && code != lockViolation && code != unableToRemoveReplaced) ||
                        attempt >= 8 || !File.Exists(tmp)) throw;
                    Thread.Sleep(Math.Min(20 << attempt, 250));
                }
            }
        }
        finally { if (File.Exists(tmp)) File.Delete(tmp); }
    }
}
