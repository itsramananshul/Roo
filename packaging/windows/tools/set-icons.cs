// Replaces the images of every icon group in Windows executables with the
// images of one .ico file, keeping each group's name and language and adding
// no group. build-windows.ps1 compiles it with the .NET Framework csc.exe.
//
//   set-icons list  <file>...         print each icon group and its images
//   set-icons set   <ico> <file>...   replace the images of every group
//   set-icons check <ico> <file>...   exit 1 unless every image of every
//                                     group is one of the .ico's images
//
// <file>::<group>,<group> limits set and check to those groups of the file
// (101 for a numbered group, IDR_MAINFRAME for a named one); set fails when
// a listed group does not exist.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

static class SetIcons
{
    const int RT_ICON = 3, RT_GROUP_ICON = 14;
    const uint LOAD_LIBRARY_AS_DATAFILE = 0x2, LOAD_LIBRARY_AS_IMAGE_RESOURCE = 0x20;

    delegate bool EnumNamesProc(IntPtr module, IntPtr type, IntPtr name, IntPtr param);
    delegate bool EnumLangsProc(IntPtr module, IntPtr type, IntPtr name, ushort lang, IntPtr param);

    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool FreeLibrary(IntPtr module);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool EnumResourceNames(IntPtr module, IntPtr type, EnumNamesProc proc, IntPtr param);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, EnumLangsProc proc, IntPtr param);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr FindResourceEx(IntPtr module, IntPtr type, IntPtr name, ushort lang);
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr LoadResource(IntPtr module, IntPtr res);
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr LockResource(IntPtr data);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint SizeofResource(IntPtr module, IntPtr res);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr BeginUpdateResource(string path, bool deleteExisting);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort lang, byte[] data, uint size);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool EndUpdateResource(IntPtr update, bool discard);

    // A resource name: a number or a string.
    class ResName
    {
        public int Id = -1;
        public string Text;
        public override string ToString() { return Text ?? ("#" + Id); }
        public IntPtr Alloc() { return Text != null ? Marshal.StringToHGlobalUni(Text) : (IntPtr)Id; }
        public void Free(IntPtr p) { if (Text != null) Marshal.FreeHGlobal(p); }
        public static ResName From(IntPtr p)
        {
            var n = new ResName();
            if ((ulong)p.ToInt64() < 0x10000) n.Id = (int)p.ToInt64(); else n.Text = Marshal.PtrToStringUni(p);
            return n;
        }
    }

    class Image
    {
        public byte Width, Height, Colors;
        public ushort Planes, BitCount;
        public int Id;
        public byte[] Data;
    }

    class Group
    {
        public ResName Name;
        public ushort Lang;
        public List<Image> Images = new List<Image>();
    }

    static int Main(string[] args)
    {
        try
        {
            if (args.Length >= 2 && args[0] == "list")
            {
                for (int i = 1; i < args.Length; i++) List(args[i]);
                return 0;
            }
            if (args.Length >= 3 && (args[0] == "set" || args[0] == "check"))
            {
                List<Image> ico = ReadIco(args[1]);
                bool ok = true;
                for (int i = 2; i < args.Length; i++)
                    ok &= args[0] == "set" ? Set(ico, args[i]) : Check(ico, args[i]);
                return ok ? 0 : 1;
            }
            Console.Error.WriteLine("usage: set-icons list <file>... | set <ico> <file>... | check <ico> <file>...");
            return 2;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("set-icons: " + e.Message);
            return 1;
        }
    }

    static void List(string path)
    {
        Console.WriteLine(path);
        foreach (Group g in ReadGroups(path))
        {
            Console.WriteLine("  " + g.Name + " lang " + g.Lang + ", " + g.Images.Count + " image(s)");
            foreach (Image im in g.Images)
                Console.WriteLine("    #" + im.Id + " " + (im.Width == 0 ? 256 : im.Width) + "x" + (im.Height == 0 ? 256 : im.Height) +
                                  " " + im.BitCount + "bpp " + im.Data.Length + " bytes " + Hash(im.Data).Substring(0, 12));
        }
    }

    // Splits "file::a,b" into the file and the groups wanted (null: all).
    static string Target(string arg, out HashSet<string> only)
    {
        only = null;
        int at = arg.IndexOf("::", StringComparison.Ordinal);
        if (at < 0) return arg;
        only = new HashSet<string>(arg.Substring(at + 2).Split(','), StringComparer.OrdinalIgnoreCase);
        return arg.Substring(0, at);
    }

    static bool Wanted(Group g, HashSet<string> only)
    {
        return only == null || only.Contains(g.Name.Text ?? g.Name.Id.ToString());
    }

    static bool Set(List<Image> ico, string arg)
    {
        HashSet<string> only;
        string path = Target(arg, out only);
        int total = ReadGroups(path).Count;
        List<Group> groups = ReadGroups(path).FindAll(g => Wanted(g, only));
        if (groups.Count == 0) { Console.Error.WriteLine(path + ": no icon group to set"); return false; }
        if (only != null)
            foreach (string want in only)
                if (!groups.Exists(g => string.Equals(g.Name.Text ?? g.Name.Id.ToString(), want, StringComparison.OrdinalIgnoreCase)))
                { Console.Error.WriteLine(path + ": no icon group " + want); return false; }
        int nextId = 0;
        foreach (int id in ReadIconIds(path)) nextId = Math.Max(nextId, id);
        nextId++;

        IntPtr update = BeginUpdateResource(path, false);
        if (update == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), path);
        bool done = false;
        try
        {
            // Old images go; one copy of the new images per language is shared
            // by every group of that language.
            var deleted = new HashSet<string>();
            var newIds = new Dictionary<ushort, int>();
            foreach (Group g in groups)
            {
                foreach (Image im in g.Images)
                {
                    if (!deleted.Add(im.Id + "/" + g.Lang)) continue;
                    if (!UpdateResource(update, (IntPtr)RT_ICON, (IntPtr)im.Id, g.Lang, null, 0))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), path + ": removing icon #" + im.Id);
                }
                if (!newIds.ContainsKey(g.Lang))
                {
                    newIds[g.Lang] = nextId;
                    for (int i = 0; i < ico.Count; i++)
                        if (!UpdateResource(update, (IntPtr)RT_ICON, (IntPtr)(nextId + i), g.Lang, ico[i].Data, (uint)ico[i].Data.Length))
                            throw new Win32Exception(Marshal.GetLastWin32Error(), path + ": adding icon #" + (nextId + i));
                    nextId += ico.Count;
                }
                byte[] dir = GroupDir(ico, newIds[g.Lang]);
                IntPtr name = g.Name.Alloc();
                try
                {
                    if (!UpdateResource(update, (IntPtr)RT_GROUP_ICON, name, g.Lang, dir, (uint)dir.Length))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), path + ": writing group " + g.Name);
                }
                finally { g.Name.Free(name); }
            }
            done = true;
        }
        finally
        {
            if (!EndUpdateResource(update, !done) && done)
                throw new Win32Exception(Marshal.GetLastWin32Error(), path + ": saving the resources");
        }

        int after = ReadGroups(path).Count;
        if (after != total) { Console.Error.WriteLine(path + ": " + total + " icon group(s) before, " + after + " after"); return false; }
        Console.WriteLine(path + ": " + groups.Count + " of " + total + " icon group(s) set");
        return Check(ico, arg);
    }

    static bool Check(List<Image> ico, string arg)
    {
        HashSet<string> only;
        string path = Target(arg, out only);
        var allowed = new HashSet<string>();
        foreach (Image im in ico) allowed.Add(Hash(im.Data));
        List<Group> groups = ReadGroups(path).FindAll(g => Wanted(g, only));
        bool ok = groups.Count > 0;
        if (!ok) Console.Error.WriteLine(path + ": no icon group");
        foreach (Group g in groups)
            foreach (Image im in g.Images)
                if (!allowed.Contains(Hash(im.Data)))
                {
                    Console.Error.WriteLine(path + ": icon group " + g.Name + " still has a non-Roo image (#" + im.Id + ", sha256 " + Hash(im.Data).Substring(0, 12) + ")");
                    ok = false;
                }
        return ok;
    }

    static List<Image> ReadIco(string path)
    {
        byte[] b = File.ReadAllBytes(path);
        if (b.Length < 6 || BitConverter.ToUInt16(b, 2) != 1) throw new Exception(path + " is not an .ico file");
        int count = BitConverter.ToUInt16(b, 4);
        var list = new List<Image>();
        for (int i = 0; i < count; i++)
        {
            int e = 6 + 16 * i;
            int size = BitConverter.ToInt32(b, e + 8), offset = BitConverter.ToInt32(b, e + 12);
            var data = new byte[size];
            Buffer.BlockCopy(b, offset, data, 0, size);
            list.Add(new Image {
                Width = b[e], Height = b[e + 1], Colors = b[e + 2],
                Planes = BitConverter.ToUInt16(b, e + 4), BitCount = BitConverter.ToUInt16(b, e + 6), Data = data });
        }
        if (list.Count == 0) throw new Exception(path + " has no image");
        return list;
    }

    static byte[] GroupDir(List<Image> ico, int firstId)
    {
        var ms = new MemoryStream();
        var w = new BinaryWriter(ms);
        w.Write((ushort)0); w.Write((ushort)1); w.Write((ushort)ico.Count);
        for (int i = 0; i < ico.Count; i++)
        {
            Image im = ico[i];
            w.Write(im.Width); w.Write(im.Height); w.Write(im.Colors); w.Write((byte)0);
            w.Write(im.Planes); w.Write(im.BitCount); w.Write(im.Data.Length); w.Write((ushort)(firstId + i));
        }
        return ms.ToArray();
    }

    static IntPtr Load(string path)
    {
        IntPtr m = LoadLibraryEx(path, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE);
        if (m == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), path);
        return m;
    }

    static List<int> ReadIconIds(string path)
    {
        var ids = new List<int>();
        IntPtr m = Load(path);
        try
        {
            EnumResourceNames(m, (IntPtr)RT_ICON, delegate (IntPtr mod, IntPtr t, IntPtr n, IntPtr p) {
                ResName r = ResName.From(n);
                if (r.Text == null) ids.Add(r.Id);
                return true;
            }, IntPtr.Zero);
        }
        finally { FreeLibrary(m); }
        return ids;
    }

    static byte[] ReadResource(IntPtr m, int type, IntPtr name, ushort lang)
    {
        IntPtr res = FindResourceEx(m, (IntPtr)type, name, lang);
        if (res == IntPtr.Zero) return null;
        uint size = SizeofResource(m, res);
        IntPtr p = LockResource(LoadResource(m, res));
        var data = new byte[size];
        Marshal.Copy(p, data, 0, (int)size);
        return data;
    }

    static List<Group> ReadGroups(string path)
    {
        var groups = new List<Group>();
        IntPtr m = Load(path);
        try
        {
            var names = new List<ResName>();
            EnumResourceNames(m, (IntPtr)RT_GROUP_ICON, delegate (IntPtr mod, IntPtr t, IntPtr n, IntPtr p) {
                names.Add(ResName.From(n));
                return true;
            }, IntPtr.Zero);
            foreach (ResName name in names)
            {
                IntPtr np = name.Alloc();
                try
                {
                    var langs = new List<ushort>();
                    EnumResourceLanguages(m, (IntPtr)RT_GROUP_ICON, np, delegate (IntPtr mod, IntPtr t, IntPtr n, ushort l, IntPtr p) {
                        langs.Add(l);
                        return true;
                    }, IntPtr.Zero);
                    foreach (ushort lang in langs)
                    {
                        byte[] dir = ReadResource(m, RT_GROUP_ICON, np, lang);
                        var g = new Group { Name = name, Lang = lang };
                        int count = BitConverter.ToUInt16(dir, 4);
                        for (int i = 0; i < count; i++)
                        {
                            int e = 6 + 14 * i;
                            int id = BitConverter.ToUInt16(dir, e + 12);
                            byte[] data = ReadResource(m, RT_ICON, (IntPtr)id, lang) ?? ReadResource(m, RT_ICON, (IntPtr)id, 0);
                            if (data == null) throw new Exception(path + ": group " + name + " names missing icon #" + id);
                            g.Images.Add(new Image {
                                Width = dir[e], Height = dir[e + 1], Colors = dir[e + 2],
                                Planes = BitConverter.ToUInt16(dir, e + 4), BitCount = BitConverter.ToUInt16(dir, e + 6),
                                Id = id, Data = data });
                        }
                        groups.Add(g);
                    }
                }
                finally { name.Free(np); }
            }
        }
        finally { FreeLibrary(m); }
        return groups;
    }

    static string Hash(byte[] data)
    {
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "");
    }
}
