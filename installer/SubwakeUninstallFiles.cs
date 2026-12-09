using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;

internal static class SubwakeUninstallFiles
{
    private const string DataMarker = ".subwake-owned-data";

    internal static string Normalize(string path)
    {
        string full = Path.GetFullPath(path);
        return full.Length == Path.GetPathRoot(full).Length ? full : full.TrimEnd('\\', '/');
    }

    internal static bool Within(string path, string root)
    {
        string full = Normalize(path);
        string parent = Normalize(root);
        return full.Equals(parent, StringComparison.OrdinalIgnoreCase)
            || full.StartsWith(parent.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool HasLink(string path)
    {
        for (string p = Normalize(path); p != null; p = Path.GetDirectoryName(p))
        {
            try { if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) return true; }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
        return false;
    }

    internal static List<string> Manifest()
    {
        var entries = new List<string>();
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Subwake.InstalledFiles"))
        {
            if (stream == null) throw new InvalidDataException("The embedded installation manifest is missing.");
            using (var reader = new StreamReader(stream))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length > 0) entries.Add(line);
                }
            }
        }
        if (!entries.Contains("Subwake.exe")) throw new InvalidDataException("Invalid installation manifest.");
        return entries;
    }

    internal static void RemovePayload(string root, string data, IEnumerable<string> entries)
    {
        root = Normalize(root);
        if (HasLink(root)) throw new IOException("Installation path contains a reparse point.");
        // A shared or enclosing data root can hold both the launcher and the database.
        // Only an actual data subtree of this installation needs a subtree exclusion.
        bool nestedData = Within(data, root) && !Within(root, data);
        var files = new List<string>();
        foreach (string relative in entries)
        {
            if (Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0 ||
                Array.Exists(relative.Split('\\','/'), p => p.Length == 0 || p == "." || p == ".."))
                throw new InvalidDataException("Invalid installation manifest path.");
            string path = Normalize(Path.Combine(root, relative));
            if (!Within(path, root)) throw new InvalidDataException("Invalid installation manifest path.");
            if (!nestedData || !Within(path, data)) files.Add(path);
        }
        var dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string path in files)
        {
            if (HasLink(path)) continue;
            if (File.Exists(path)) File.Delete(path);
            for (string d = Path.GetDirectoryName(path); !root.Equals(d, StringComparison.OrdinalIgnoreCase); d = Path.GetDirectoryName(d))
                dirs.Add(d);
        }
        var sorted = new List<string>(dirs);
        sorted.Sort((a, b) => b.Length.CompareTo(a.Length));
        foreach (string dir in sorted) RemoveEmpty(dir);
    }

    internal static void RemoveEmpty(string path)
    {
        if (!Directory.Exists(path) || HasLink(path)) return;
        try { Directory.Delete(path, false); }
        catch (IOException) { if (Directory.GetFileSystemEntries(path).Length == 0) throw; }
    }

    internal static void PrepareDataDirectory(string dataDir)
    {
        // Never claim an existing user directory as application-owned.
        if (Directory.Exists(dataDir)) return;
        Directory.CreateDirectory(dataDir);
        if (!HasLink(dataDir))
            File.WriteAllText(Path.Combine(dataDir, DataMarker), Normalize(dataDir));
    }

    internal static void RemoveData(string data, string install)
    {
        if (!Directory.Exists(data) || HasLink(data)) return;
        data = Normalize(data);
        if (data.Equals(Path.GetPathRoot(data), StringComparison.OrdinalIgnoreCase)) return;
        string marker = Path.Combine(data, DataMarker);
        bool marked = !HasLink(marker) && File.Exists(marker)
            && string.Equals(File.ReadAllText(marker), data, StringComparison.OrdinalIgnoreCase);
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        bool traditional = data.Equals(Normalize(Path.Combine(local, "Subwake", "backend-v1")), StringComparison.OrdinalIgnoreCase)
            || data.Equals(Normalize(Path.Combine(local, "CodeY", "backend-v1")), StringComparison.OrdinalIgnoreCase);
        // An explicitly chosen pre-existing mixed folder has no directory ownership proof.
        // Preserve its subdirectories; remove only the application's known state filenames.
        if ((marked || traditional) && !Within(install, data))
        {
            foreach (string sub in new[] { "files", "computer-use-ultra", "qq-bridge", @"skills\responsibilities" })
                RemoveDataTree(Path.Combine(data, sub));
            RemoveEmpty(Path.Combine(data, "skills"));
        }
        var state = new List<string> { "connection-v1.json", "coordinator-profile.json", "backend.lock",
            "cancel-agents-on-quit", "database-choice.txt" };
        foreach (string name in new[] { "subwake.sqlite3", "codey.sqlite3" })
            foreach (string suffix in new[] { "", "-wal", "-shm", "-journal" }) state.Add(name + suffix);
        if (marked) state.Add(DataMarker);
        foreach (string name in state)
        {
            string path = Path.Combine(data, name);
            if (!HasLink(path) && File.Exists(path)) File.Delete(path);
        }
        RemoveEmpty(data);
    }

    internal static void RemoveDataTree(string dir)
    {
        if (!Directory.Exists(dir) || HasLink(dir)) return;
        foreach (string path in Directory.EnumerateFileSystemEntries(dir))
        {
            var attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0) continue;
            if ((attrs & FileAttributes.Directory) != 0) RemoveDataTree(path);
            else if (!HasLink(path)) File.Delete(path);
        }
        RemoveEmpty(dir);
    }
}
