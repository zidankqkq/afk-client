using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AfkClient.App;

/// <summary>
/// Where the app keeps its things: %APPDATA%\AfkClient. Settings and the account list are plain JSON; Microsoft
/// sign-in tokens are kept apart, encrypted with Windows' per-user protection (DPAPI), so they are unreadable to
/// another Windows user and on another PC. AFKCLIENT_DATA points it elsewhere (used by the tests).
/// </summary>
public static class Store
{
    public static readonly string Folder =
        Environment.GetEnvironmentVariable("AFKCLIENT_DATA") is { Length: > 0 } custom
            ? custom
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "AfkClient");

    private static string ConfigPath => Path.Combine(Folder, "settings.json");
    private static string TokensPath => Path.Combine(Folder, "signins.dat");
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("AfkClient sign-ins v1");
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    public static AppConfig LoadConfig()
    {
        try
        {
            if (File.Exists(ConfigPath)) return JsonSerializer.Deserialize<AppConfig>(File.ReadAllText(ConfigPath)) ?? new AppConfig();
        }
        catch
        {
            // A damaged file is kept aside rather than lost, and the app starts fresh.
            try { File.Copy(ConfigPath, ConfigPath + ".damaged", true); } catch { }
        }
        return new AppConfig();
    }

    public static void SaveConfig(AppConfig config) => WriteAtomic(ConfigPath, Encoding.UTF8.GetBytes(JsonSerializer.Serialize(config, Json)));

    public static Dictionary<string, JsonNode?> LoadTokens()
    {
        try
        {
            if (!File.Exists(TokensPath)) return [];
            var plain = Unprotect(File.ReadAllBytes(TokensPath));
            return JsonSerializer.Deserialize<Dictionary<string, JsonNode?>>(plain) ?? [];
        }
        catch
        {
            return [];
        }
    }

    public static void SaveTokens(Dictionary<string, JsonNode?> tokens)
    {
        var plain = JsonSerializer.SerializeToUtf8Bytes(tokens);
        try { WriteAtomic(TokensPath, Protect(plain)); }
        finally { Array.Clear(plain); }
    }

    private static void WriteAtomic(string path, byte[] bytes)
    {
        Directory.CreateDirectory(Folder);
        var tmp = path + ".tmp";
        File.WriteAllBytes(tmp, bytes);
        File.Move(tmp, path, true);
    }

    // ---- DPAPI ---------------------------------------------------------------------------------------------------

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob { public int Size; public IntPtr Data; }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CryptProtectData(ref Blob input, string? description, ref Blob entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CryptUnprotectData(ref Blob input, IntPtr description, ref Blob entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr mem);

    private const int UiForbidden = 0x1;

    private static byte[] Protect(byte[] data) => Run(data, true);
    private static byte[] Unprotect(byte[] data) => Run(data, false);

    private static byte[] Run(byte[] data, bool protect)
    {
        var inH = GCHandle.Alloc(data, GCHandleType.Pinned);
        var enH = GCHandle.Alloc(Entropy, GCHandleType.Pinned);
        try
        {
            var input = new Blob { Size = data.Length, Data = inH.AddrOfPinnedObject() };
            var entropy = new Blob { Size = Entropy.Length, Data = enH.AddrOfPinnedObject() };
            bool ok = protect
                ? CryptProtectData(ref input, "AfkClient", ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden, out var output)
                : CryptUnprotectData(ref input, IntPtr.Zero, ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden, out output);
            if (!ok) throw new InvalidOperationException($"Windows data protection failed ({Marshal.GetLastWin32Error()})");
            try
            {
                var result = new byte[output.Size];
                Marshal.Copy(output.Data, result, 0, output.Size);
                return result;
            }
            finally { LocalFree(output.Data); }
        }
        finally
        {
            inH.Free();
            enH.Free();
        }
    }
}
