using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

internal static class ExecutableIcon
{
    private const int IconImage = 3;
    private const int IconGroup = 14;
    private const int ElectronIcon = 1;
    private const ushort English = 1033;
    private const int ImageIdBase = 2000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr BeginUpdateResource(string file, bool deleteResources);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] data, uint length);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EndUpdateResource(IntPtr update, bool discard);

    private static void Put(IntPtr resource, int type, int id, byte[] bytes)
    {
        if (!UpdateResource(resource, (IntPtr)type, (IntPtr)id, English, bytes, (uint)bytes.Length))
            throw new Win32Exception();
    }

    public static int Main(string[] args)
    {
        if (args.Length != 2)
        {
            Console.Error.WriteLine("Usage: ExecutableIcon.exe <staged Electron exe> <ico>");
            return 2;
        }

        try
        {
            Apply(args[0], args[1]);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    private static void Apply(string exe, string icon)
    {
        byte[] bytes = File.ReadAllBytes(icon);
        using (var source = new BinaryReader(new MemoryStream(bytes, false)))
        using (var group = new MemoryStream())
        using (var target = new BinaryWriter(group))
        {
            ushort reserved = source.ReadUInt16();
            ushort kind = source.ReadUInt16();
            ushort count = source.ReadUInt16();
            int tableEnd = 6 + 16 * count;
            if (reserved != 0 || kind != 1 || count == 0 || count > 256 || tableEnd > bytes.Length)
                throw new InvalidDataException("Invalid Windows icon directory.");
            target.Write(reserved);
            target.Write(kind);
            target.Write(count);

            var update = BeginUpdateResource(exe, false);
            if (update == IntPtr.Zero) throw new Win32Exception();
            try
            {
                for (int index = 0; index < count; index++)
                {
                    // Copy the ICO descriptor up through the image length. A PE group
                    // ends each descriptor with a resource ID in place of a file offset.
                    target.Write(source.ReadBytes(12));
                    uint length = BitConverter.ToUInt32(bytes, 6 + 16 * index + 8);
                    uint offset = source.ReadUInt32();
                    if (length == 0 || offset < tableEnd || (long)offset + length > bytes.Length)
                        throw new InvalidDataException("Windows icon image exceeds the file.");
                    byte[] image = new byte[length];
                    Buffer.BlockCopy(bytes, (int)offset, image, 0, (int)length);
                    ushort id = (ushort)(ImageIdBase + index);
                    Put(update, IconImage, id, image);
                    target.Write(id);
                }
                Put(update, IconGroup, ElectronIcon, group.ToArray());
            }
            catch
            {
                EndUpdateResource(update, true);
                throw;
            }
            if (!EndUpdateResource(update, false)) throw new Win32Exception();
        }
    }
}
