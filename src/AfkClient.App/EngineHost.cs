using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows.Threading;

namespace AfkClient.App;

/// <summary>
/// Runs the account engine (Node.js, engine.js) as a hidden child process and talks to it in JSON lines.
/// The child is tied to this process with a Windows job object, so it can never outlive the app.
/// </summary>
public sealed class EngineHost : IDisposable
{
    private Process? _process;
    private readonly Dispatcher _ui;
    private readonly object _writeLock = new();
    private IntPtr _job;
    private bool _disposed;

    public event Action<JsonObject>? Message;
    public event Action<string>? Exited;

    public EngineHost(Dispatcher ui) { _ui = ui; }

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };

    public bool Running => _process is { HasExited: false };

    /// <summary>The engine folder: "engine" beside the exe when published; the source folders while developing.</summary>
    public static (string node, string script)? Locate()
    {
        var baseDir = AppContext.BaseDirectory;
        var published = Path.Combine(baseDir, "engine");
        if (File.Exists(Path.Combine(published, "node.exe")) && File.Exists(Path.Combine(published, "engine.js")))
            return (Path.Combine(published, "node.exe"), Path.Combine(published, "engine.js"));

        for (var dir = new DirectoryInfo(baseDir); dir != null; dir = dir.Parent)
        {
            var script = Path.Combine(dir.FullName, "src", "AfkClient.Engine", "engine.js");
            var node = Path.Combine(dir.FullName, "third_party", "node", "node.exe");
            if (File.Exists(script) && File.Exists(node)) return (node, script);
        }
        return null;
    }

    public void Start()
    {
        var found = Locate() ?? throw new FileNotFoundException("The engine folder (engine\\node.exe and engine\\engine.js) is missing next to AfkClient.exe.");
        var psi = new ProcessStartInfo
        {
            FileName = found.node,
            WorkingDirectory = Path.GetDirectoryName(found.script)!,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
            StandardInputEncoding = new UTF8Encoding(false)
        };
        psi.ArgumentList.Add(found.script);
        psi.Environment["NODE_ENV"] = "production";

        var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
        p.Start();
        // Below normal: a game or anything else on the PC always comes first; the accounts only need a little, rarely.
        try { p.PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
        TieToThisProcess(p);
        _process = p;

        var reader = p.StandardOutput;
        new Thread(() =>
        {
            try
            {
                string? line;
                while ((line = reader.ReadLine()) != null)
                {
                    JsonObject? msg = null;
                    try { msg = JsonNode.Parse(line) as JsonObject; } catch { }
                    if (msg != null) _ui.BeginInvoke(() => Message?.Invoke(msg));
                }
            }
            catch { }
        }) { IsBackground = true, Name = "engine-out" }.Start();

        var err = p.StandardError;
        new Thread(() =>
        {
            try
            {
                string? line;
                while ((line = err.ReadLine()) != null)
                {
                    var text = line;
                    if (text.Length > 0) _ui.BeginInvoke(() => Message?.Invoke(new JsonObject { ["t"] = "log", ["text"] = text }));
                }
            }
            catch { }
        }) { IsBackground = true, Name = "engine-err" }.Start();

        p.Exited += (_, _) =>
        {
            int code = 0;
            try { code = p.ExitCode; } catch { }
            if (!_disposed) _ui.BeginInvoke(() => Exited?.Invoke($"The engine stopped (exit code {code})."));
        };
    }

    public void Send(object message)
    {
        var p = _process;
        if (p == null || p.HasExited) return;
        var line = JsonSerializer.Serialize(message, JsonOptions);
        lock (_writeLock)
        {
            try
            {
                p.StandardInput.WriteLine(line);
                p.StandardInput.Flush();
            }
            catch { /* engine gone; Exited reports it */ }
        }
    }

    /// <summary>Asks the engine to say goodbye to every server, then waits a moment for it.</summary>
    public void Stop()
    {
        var p = _process;
        if (p == null) return;
        try
        {
            if (!p.HasExited)
            {
                Send(new { t = "quit" });
                if (!p.WaitForExit(2500)) p.Kill();
            }
        }
        catch { }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Stop();
        _process?.Dispose();
        if (_job != IntPtr.Zero) { CloseHandle(_job); _job = IntPtr.Zero; }
    }

    // ---- job object: the engine dies with the app, even if the app is killed ----------------------------------------

    private void TieToThisProcess(Process p)
    {
        try
        {
            _job = CreateJobObject(IntPtr.Zero, null);
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            int len = Marshal.SizeOf(info);
            var ptr = Marshal.AllocHGlobal(len);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                SetInformationJobObject(_job, 9 /* ExtendedLimitInformation */, ptr, (uint)len);
            }
            finally { Marshal.FreeHGlobal(ptr); }
            AssignProcessToJobObject(_job, p.Handle);
        }
        catch { /* best effort: the engine also quits when its input closes */ }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr CreateJobObject(IntPtr a, string? name);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);
}
