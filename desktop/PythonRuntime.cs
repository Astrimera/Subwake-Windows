using System;
using System.Diagnostics;
using System.IO;

internal static class PythonRuntime
{
    internal static void Configure(ProcessStartInfo start)
    {
        string overridePath = Environment.GetEnvironmentVariable("CODEY_PYTHON");
        if (!String.IsNullOrWhiteSpace(overridePath))
        {
            start.FileName = overridePath;
            return;
        }

        string programs = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "Python");
        string defaultPython = Path.Combine(programs, "Python311", "python.exe");
        if (File.Exists(defaultPython))
        {
            start.FileName = defaultPython;
            return;
        }

        string launcher = Path.Combine(programs, "Launcher", "py.exe");
        if (!File.Exists(launcher))
            launcher = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "py.exe");
        if (!File.Exists(launcher))
            throw new FileNotFoundException("Install Python 3.11 or later, or set CODEY_PYTHON to its executable.");
        start.FileName = launcher;
        start.Arguments = "-3 " + start.Arguments;
    }
}
