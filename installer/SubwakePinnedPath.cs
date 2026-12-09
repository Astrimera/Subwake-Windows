using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// A directory opened without FILE_SHARE_DELETE cannot be replaced between validation and a write.
internal sealed class SubwakePinnedPath : IDisposable
{
    private readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
    [StructLayout(LayoutKind.Sequential)]
    internal struct Info
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);

    internal static SubwakePinnedPath Open(string path, bool create)
    {
        var result = new SubwakePinnedPath();
        try
        {
            string full = Path.GetFullPath(path);
            string current = Path.GetPathRoot(full);
            result.Pin(current);
            foreach (string part in full.Substring(current.Length).Split(new char[] {'\\','/'}, StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, part);
                if (create && !Directory.Exists(current)) Directory.CreateDirectory(current);
                result.Pin(current);
            }
            return result;
        }
        catch { result.Dispose(); throw; }
    }

    private void Pin(string path)
    {
        SafeFileHandle handle = CreateFile(path, 0x80, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (handle.IsInvalid) { int err=Marshal.GetLastWin32Error(); handle.Dispose(); throw new Win32Exception(err, path); }
        handles.Add(handle);
        Info info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if ((info.Attributes & 0x410) != 0x10) throw new IOException("Installation directory is not a plain directory: " + path);
    }

    public void Dispose()
    {
        for (int i = handles.Count-1; i >= 0; i--) handles[i].Dispose();
    }
}
