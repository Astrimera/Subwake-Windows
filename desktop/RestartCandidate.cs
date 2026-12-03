using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

internal static class RestartCandidate
{
    // A previous release may boot successfully but cannot deliver the
    // continuation to its caller. Check the handshake before it sees the store.
    internal static bool SupportsHandoff(string staged)
    {
        string probeDir = Path.Combine(Path.GetTempPath(), "subwake-handoff-probe-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(probeDir);
            var start = new ProcessStartInfo(staged, "--print-restart-protocol") {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = probeDir,
                RedirectStandardOutput = true,
            };
            start.EnvironmentVariables["SUBWAKE_DATA_DIR"] = probeDir;
            start.EnvironmentVariables.Remove("SUBWAKE_RESTART_REQUEST_ID");
            using (var child = Process.Start(start))
            {
                char[] bounded = new char[64];
                var output = child.StandardOutput.ReadBlockAsync(bounded, 0, bounded.Length);
                if (!child.WaitForExit(5000))
                {
                    child.Kill();
                    child.WaitForExit(5000);
                    return false;
                }
                return child.ExitCode == 0 && output.Wait(1000) && output.Result < bounded.Length &&
                    new string(bounded, 0, output.Result).TrimEnd('\r', '\n') == "SUBWAKE_RESTART_V1";
            }
        }
        catch (Exception) { return false; }
        finally
        {
            // Only remove an empty directory we created.
            try { Directory.Delete(probeDir); } catch (IOException) {} catch (UnauthorizedAccessException) {}
        }
    }
}
