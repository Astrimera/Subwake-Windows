using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class SubwakeStorage
{
    private static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    private static readonly SecurityIdentifier SystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
    private static readonly SecurityIdentifier Admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

    internal static void CheckPath(string path)
    {
        if (SubwakeUninstallFiles.HasLink(path))
            throw new IOException("A Subwake storage path contains a reparse point: " + path);
    }

    private static bool Trusted(IdentityReference sid)
    {
        return User.Equals(sid) || Admins.Equals(sid) || SystemSid.Equals(sid);
    }

    internal static void PrepareRoot(string path, bool data)
    {
        path = SubwakeUninstallFiles.Normalize(path);
        if (path.Equals(Path.GetPathRoot(path), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Select a dedicated Subwake directory below the drive root.");
        CheckPath(path);
        bool exists = Directory.Exists(path);
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { User, SystemSid, Admins })
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        if (!exists)
        {
            using (SubwakePinnedPath parent = SubwakePinnedPath.Open(Path.GetDirectoryName(path), true))
                Directory.CreateDirectory(path, acl);
        }

        using (SubwakePinnedPath rootPin = SubwakePinnedPath.Open(path, false))
        {
            var current = Directory.GetAccessControl(path);
            if (!Trusted(current.GetOwner(typeof(SecurityIdentifier))))
                throw new IOException("Subwake directory has an unexpected owner: " + path);
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string entry in Directory.EnumerateFileSystemEntries(path)) names.Add(Path.GetFileName(entry));
            var owned = data
                ? new HashSet<string>(DataEntries, StringComparer.OrdinalIgnoreCase)
                : new HashSet<string>(InstallEntries, StringComparer.OrdinalIgnoreCase);
            byte[] directoryAcl = acl.GetSecurityDescriptorBinaryForm();
            bool dedicated = names.Count == 0 || (names.IsSubsetOf(owned) &&
                (data ? Array.Exists(DataMarkers, names.Contains)
                      : names.Contains("install-config.json") && names.Contains("Subwake.exe")));
            if (!dedicated)
            {
                if (new RawSecurityDescriptor(current.GetSecurityDescriptorBinaryForm(), 0).DiscretionaryAcl == null)
                    throw new IOException("The shared directory has no access restrictions: " + path);
                foreach (FileSystemAccessRule rule in current.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                    if (rule.AccessControlType == AccessControlType.Allow && !Trusted(rule.IdentityReference))
                        throw new IOException("The shared directory has permissions for other accounts. Choose a dedicated Subwake folder: " + path);
            }
            else ApplyPrivate(path, true, directoryAcl);
            // Existing files may carry explicit grants that override newly restricted inheritance.
            foreach (string entry in Directory.EnumerateFileSystemEntries(path))
                if (owned.Contains(Path.GetFileName(entry)))
                    InspectTree(entry, data, directoryAcl);
        }
    }

    private static readonly string[] InstallEntries = {
        "Subwake.exe", "Uninstall-Subwake.exe", "app", "assets", "backend", "install-config.json", ".subwake-update.lock"
    };
    private static readonly string[] DataMarkers = {
        "subwake.sqlite3", "codey.sqlite3", ".subwake-owned-data", ".subwake-private-v1",
        "coordinator-profile.json", "qq-bridge"
    };
    private static readonly string[] DataEntries = {
        ".subwake-owned-data", ".subwake-private-v1", ".im-endpoint-key", "backend.lock", "connection-v1.json", "coordinator-profile.json",
        "database-choice.txt", "cancel-agents-on-quit", "subwake.sqlite3", "subwake.sqlite3-shm", "subwake.sqlite3-wal", "subwake.sqlite3-journal",
        "codey.sqlite3", "codey.sqlite3-shm", "codey.sqlite3-wal", "codey.sqlite3-journal", "files", "backups", "skills", "snapshots",
        "qq-bridge", "computer-use-ultra", "worktrees", "tool_outputs", "review-scratch", "installed-plugins", "installed-skills", "installed-mcp", "AGENTS.md", "AGENTS.override.md", "codex-config.toml"
    };

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetKernelObjectSecurity(Microsoft.Win32.SafeHandles.SafeFileHandle handle, uint security, byte[] descriptor);

    private static void ApplyPrivate(string path, bool dir, byte[] directoryAcl)
    {
        using (var file = SubwakePinnedPath.CreateFile(path, 0x60080, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
        {
            if (file.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), path);
            SubwakePinnedPath.Info info;
            if (!SubwakePinnedPath.GetFileInformationByHandle(file, out info)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            if ((info.Attributes & 0x400) != 0 || !dir && info.Links != 1)
                throw new IOException("Refusing to change permissions through a link: " + path);
            FileSystemSecurity current = dir ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
            if (!Trusted(current.GetOwner(typeof(SecurityIdentifier)))) throw new IOException("Unexpected file owner: " + path);
            byte[] acl = directoryAcl;
            if (!dir)
            {
                var policy = new FileSecurity();
                policy.SetAccessRuleProtection(true, false);
                foreach (var sid in new[] { User, Admins, SystemSid })
                    policy.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
                acl = policy.GetSecurityDescriptorBinaryForm();
            }
            if (!SetKernelObjectSecurity(file, 0x80000004, acl))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), path);
        }
    }

    private static void InspectTree(string path, bool data, byte[] acl)
    {
        var attrs = File.GetAttributes(path);
        if ((attrs & FileAttributes.ReparsePoint) != 0)
        {
            if (data && !Array.Exists(DataEntries, name => string.Equals(name, Path.GetFileName(path), StringComparison.OrdinalIgnoreCase))) return; // Links inside worktrees are not storage targets.
            throw new IOException("A reparse point was found inside the installation: " + path);
        }
        if ((attrs & FileAttributes.Directory) != 0)
        {
            using (SubwakePinnedPath pin = SubwakePinnedPath.Open(path, false))
            {
                ApplyPrivate(path, true, acl);
                foreach (string child in Directory.EnumerateFileSystemEntries(path)) InspectTree(child, data, acl);
            }
        }
        else ApplyPrivate(path, false, acl);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string from, string to, int flags);

    internal static void WriteFile(string path, Action<Stream> write)
    {
        using (SubwakePinnedPath pinned = SubwakePinnedPath.Open(Path.GetDirectoryName(path), true))
        {
            CheckPath(path);
            string parent = Path.GetDirectoryName(path);
            string temp = Path.Combine(parent, ".subwake-write-" + Guid.NewGuid().ToString("N"));
            try
            {
                using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                { write(file); file.Flush(true); }
                CheckPath(path);
                // Replace the directory entry. Never truncate an existing hard-linked file.
                if (!MoveFileEx(temp, path, 1 | 8))
                    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }

    internal static void WriteText(string path, string value)
    {
        byte[] bytes = new UTF8Encoding(false).GetBytes(value);
        WriteFile(path, delegate(Stream output) { output.Write(bytes, 0, bytes.Length); });
    }
}
