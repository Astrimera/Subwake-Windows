using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

internal static class SubwakeShortcut
{
    internal const string AppId = "Subwake.Desktop";

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
        InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr findData, uint flags);
        void GetIDList(out IntPtr list);
        void SetIDList(IntPtr list);
        void GetDescription(IntPtr text, int length);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory(IntPtr text, int length);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
        void GetArguments(IntPtr text, int length);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short key);
        void SetHotkey(short key);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation(IntPtr text, int length, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PropertyKey
    {
        public Guid Format;
        public uint Id;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct StringVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public IntPtr Text;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),
        InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, IntPtr value);
        void SetValue(ref PropertyKey key, ref StringVariant value);
        void Commit();
    }

    internal static void Create(string path, string target, string directory, string appId, string description)
    {
        if (!Path.IsPathRooted(path)) throw new IOException("Missing Windows shortcut folder.");
        var link = (IShellLinkW)new ShellLink();
        try
        {
            link.SetPath(target);
            link.SetWorkingDirectory(directory);
            link.SetIconLocation(target, 0);
            link.SetDescription(description);
            if (appId != null) SetAppId(link, appId);
            ((IPersistFile)link).Save(path, true);
        }
        finally { Marshal.FinalReleaseComObject(link); }
    }

    private static void SetAppId(IShellLinkW link, string appId)
    {
        // PKEY_AppUserModel_ID must be present in the first saved .lnk.
        var store = (IPropertyStore)link;
        var key = new PropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };
        var value = new StringVariant { Type = (ushort)VarEnum.VT_LPWSTR, Text = Marshal.StringToCoTaskMemUni(appId) };
        try
        {
            store.SetValue(ref key, ref value);
            store.Commit();
        }
        finally { Marshal.FreeCoTaskMem(value.Text); }
    }

    internal static string ReadTarget(string path)
    {
        return LoadLink(path, null);
    }

    internal static void UpgradeExisting(string folder, string launcher)
    {
        if (!Path.IsPathRooted(folder)) return;
        string path = Path.Combine(folder, "Subwake.lnk");
        try
        {
            if (File.Exists(path) && !SubwakeUninstallFiles.HasLink(path)) LoadLink(path, launcher);
        }
        catch (COMException) { } // An unavailable optional shortcut must not abort an update.
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static string LoadLink(string path, string launcher)
    {
        var link = (IShellLinkW)new ShellLink();
        try
        {
            // IPropertyStore rejects SetValue after a read-only IPersistFile load.
            ((IPersistFile)link).Load(path, launcher == null ? 0 : 2); // STGM_READ / STGM_READWRITE
            var target = new StringBuilder(32768);
            link.GetPath(target, target.Capacity, IntPtr.Zero, 4); // SLGP_RAWPATH, no resolution
            if (launcher != null && string.Equals(target.ToString(), launcher, StringComparison.OrdinalIgnoreCase))
            {
                link.SetIconLocation(launcher, 0);
                SetAppId(link, AppId);
                ((IPersistFile)link).Save(path, true);
            }
            return target.ToString();
        }
        finally { Marshal.FinalReleaseComObject(link); }
    }
}
