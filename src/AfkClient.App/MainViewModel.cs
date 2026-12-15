using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Data;
using System.Windows.Threading;

namespace AfkClient.App;

public sealed class MainViewModel : Observable
{
    private readonly EngineHost _engine;
    private readonly Dictionary<string, JsonNode?> _tokens;
    private readonly HashSet<string> _wanted = []; // accounts the user has connected and not disconnected
    private readonly DispatcherTimer _saveTimer;
    private readonly DispatcherTimer _applyTimer;
    private readonly DispatcherTimer _countdownTimer;
    private bool _quitting;
    private int _pingReq;
    private int _engineRestarts;

    public AppConfig Config { get; }

    /// <summary>Started with --resume: reconnect the accounts that were online last time, once, whatever the setting says.</summary>
    public bool ResumeOnce { get; set; }
    public ObservableCollection<AccountVm> Accounts { get; } = [];
    public ObservableCollection<ChatLine> Chat { get; } = [];
    public ICollectionView ChatView { get; }
    public IReadOnlyList<string> Versions { get; } = ["auto", "26.1", "1.21.11", "1.21.10", "1.21.9", "1.21.8"];

    public MainViewModel()
    {
        Config = Store.LoadConfig();
        _tokens = Store.LoadTokens();
        foreach (var a in Config.Accounts) AddVm(new AccountVm(a));

        ChatView = CollectionViewSource.GetDefaultView(Chat);
        ChatView.Filter = o => o is ChatLine l && ShowLine(l);

        var ui = Application.Current.Dispatcher;
        _saveTimer = new DispatcherTimer(TimeSpan.FromMilliseconds(600), DispatcherPriority.Background, (_, _) => { _saveTimer!.Stop(); SaveNow(); }, ui) { IsEnabled = false };
        _countdownTimer = new DispatcherTimer(TimeSpan.FromSeconds(1), DispatcherPriority.Background, (_, _) => { foreach (var a in Accounts) if (a.Counting) a.RefreshCountdown(); }, ui);
        _applyTimer = new DispatcherTimer(TimeSpan.FromMilliseconds(700), DispatcherPriority.Background, (_, _) => { _applyTimer!.Stop(); ApplySettingsToRunning(); }, ui) { IsEnabled = false };

        _engine = new EngineHost(ui);
        _engine.Message += OnEngine;
        _engine.Exited += OnEngineExited;

        ConnectCommand = new Command(Connect);
        DisconnectCommand = new Command(() => Disconnect(Accounts.Where(a => a.IsChecked).ToList()));
        DisconnectAllCommand = new Command(() => Disconnect(Accounts.ToList()));
        CheckServerCommand = new Command(CheckServer);
        AddMicrosoftCommand = new Command(AddMicrosoft);
        AddOfflineCommand = new Command(AddOffline);
        RemoveCommand = new Command(p => { if (p is AccountVm a) Remove(a); });
        SignInAgainCommand = new Command(p => { if (p is AccountVm a) SignInAgain(a); });
        CheckAllCommand = new Command(() => { foreach (var a in Accounts) a.IsChecked = true; });
        CheckNoneCommand = new Command(() => { foreach (var a in Accounts) a.IsChecked = false; });
        CheckOnlineCommand = new Command(() => { foreach (var a in Accounts) a.IsChecked = a.State == "online"; });
        SendCommand = new Command(Send);
        RepeatCommand = new Command(ToggleRepeat);
        ClearChatCommand = new Command(() => { Chat.Clear(); _recent.Clear(); });
        CopyCodeCommand = new Command(() => { if (Code != null) TrySetClipboard(Code); });
        OpenCodePageCommand = new Command(() => { if (CodeUrl != null) OpenUrl(CodeUrl); });
        CloseCodeCommand = new Command(() => { CodeVisible = false; });
    }

    public void StartEngine()
    {
        try
        {
            _engine.Start();
            EngineProblem = null;
        }
        catch (Exception e)
        {
            EngineProblem = e.Message;
        }
    }

    // ---- commands ------------------------------------------------------------------------------------------------

    public Command ConnectCommand { get; }
    public Command DisconnectCommand { get; }
    public Command DisconnectAllCommand { get; }
    public Command CheckServerCommand { get; }
    public Command AddMicrosoftCommand { get; }
    public Command AddOfflineCommand { get; }
    public Command RemoveCommand { get; }
    public Command SignInAgainCommand { get; }
    public Command CheckAllCommand { get; }
    public Command CheckNoneCommand { get; }
    public Command CheckOnlineCommand { get; }
    public Command SendCommand { get; }
    public Command RepeatCommand { get; }
    public Command ClearChatCommand { get; }
    public Command CopyCodeCommand { get; }
    public Command OpenCodePageCommand { get; }
    public Command CloseCodeCommand { get; }

    // ---- what the window shows -----------------------------------------------------------------------------------

    private string _page = "connect";
    public string Page { get => _page; set => Set(ref _page, value); }

    private string? _engineProblem;
    public string? EngineProblem { get => _engineProblem; set => Set(ref _engineProblem, value); }

    private string _usage = "Starting…";
    public string Usage { get => _usage; set => Set(ref _usage, value); }

    // The same figures one by one, for the engine panel at the foot of the sidebar.
    private int _engineOnline;
    public int EngineOnline { get => _engineOnline; set => Set(ref _engineOnline, value); }
    private string _engineRam = "–";
    public string EngineRam { get => _engineRam; set => Set(ref _engineRam, value); }
    private string _engineCpu = "–";
    public string EngineCpu { get => _engineCpu; set => Set(ref _engineCpu, value); }

    private string? _notice;
    public string? Notice { get => _notice; set => Set(ref _notice, value); }

    private string _serverInfo = "";
    public string ServerInfo { get => _serverInfo; set => Set(ref _serverInfo, value); }

    private string _chatInput = "";
    public string ChatInput { get => _chatInput; set => Set(ref _chatInput, value); }

    private string _newOfflineName = "";
    public string NewOfflineName { get => _newOfflineName; set => Set(ref _newOfflineName, value); }

    private bool _repeatRunning;
    public bool RepeatRunning { get => _repeatRunning; set { if (Set(ref _repeatRunning, value)) Raise(nameof(RepeatLabel)); } }
    public string RepeatLabel => RepeatRunning ? "Stop repeating" : "Start repeating";

    public int CheckedCount => Accounts.Count(a => a.IsChecked);
    public string ConnectLabel => CheckedCount switch { 0 => "Connect", 1 => "Connect 1 account", var n => $"Connect {n} accounts" };
    public string DisconnectLabel => CheckedCount switch { 0 => "Disconnect", 1 => "Disconnect 1", var n => $"Disconnect {n}" };
    public string AccountsSummary
    {
        get
        {
            int online = Accounts.Count(a => a.State == "online");
            return Accounts.Count == 0 ? "No accounts yet" : $"{online} of {Accounts.Count} online · {CheckedCount} ticked";
        }
    }
    public bool HasNoAccounts => Accounts.Count == 0;

    public bool ChatCheckedOnly
    {
        get => Config.ChatCheckedOnly;
        set { if (Config.ChatCheckedOnly == value) return; Config.ChatCheckedOnly = value; Raise(); ChatView.Refresh(); SaveSoon(); }
    }

    // Sign-in code panel
    private bool _codeVisible;
    public bool CodeVisible { get => _codeVisible; set => Set(ref _codeVisible, value); }
    private string? _code;
    public string? Code { get => _code; set => Set(ref _code, value); }
    private string? _codeUrl;
    public string? CodeUrl { get => _codeUrl; set => Set(ref _codeUrl, value); }
    private string _codeFor = "";
    public string CodeFor { get => _codeFor; set => Set(ref _codeFor, value); }

    // ---- accounts ------------------------------------------------------------------------------------------------

    private void AddVm(AccountVm vm)
    {
        vm.CheckedChanged += _ =>
        {
            Raise(nameof(CheckedCount)); Raise(nameof(ConnectLabel)); Raise(nameof(DisconnectLabel)); Raise(nameof(AccountsSummary));
            if (Config.ChatCheckedOnly) ChatView?.Refresh();
            SaveSoon();
        };
        Accounts.Add(vm);
        RaiseCounts();
    }

    private void RaiseCounts()
    {
        Raise(nameof(CheckedCount)); Raise(nameof(ConnectLabel)); Raise(nameof(DisconnectLabel)); Raise(nameof(AccountsSummary)); Raise(nameof(HasNoAccounts));
    }

    private void AddMicrosoft()
    {
        if (Accounts.Any(a => a.SigningIn))
        {
            Notice = "Finish the sign-in that is open first.";
            return;
        }
        var saved = new SavedAccount { Id = "ms-" + Guid.NewGuid().ToString("N")[..12], Type = "microsoft", Name = "New account", Checked = true };
        var vm = new AccountVm(saved) { SigningIn = true, Detail = "Waiting for Microsoft…" };
        AddVm(vm);
        _engine.Send(new { t = "signin", id = saved.Id });
        Page = "accounts";
    }

    private void SignInAgain(AccountVm a)
    {
        if (a.IsOffline) return;
        a.SigningIn = true;
        a.Detail = "Waiting for Microsoft…";
        _tokens.Remove(a.Id);
        _engine.Send(new { t = "forget", id = a.Id });
        _engine.Send(new { t = "signin", id = a.Id });
    }

    private void AddOffline()
    {
        var name = NewOfflineName.Trim();
        if (!System.Text.RegularExpressions.Regex.IsMatch(name, "^[A-Za-z0-9_]{3,16}$"))
        {
            Notice = "An offline name is 3 to 16 letters, digits or underscores.";
            return;
        }
        if (Accounts.Any(a => a.IsOffline && a.Name.Equals(name, StringComparison.OrdinalIgnoreCase)))
        {
            Notice = $"{name} is already in the list.";
            return;
        }
        var saved = new SavedAccount { Id = "off-" + Guid.NewGuid().ToString("N")[..12], Type = "offline", Name = name, Checked = true };
        Config.Accounts.Add(saved);
        AddVm(new AccountVm(saved));
        NewOfflineName = "";
        SaveSoon();
    }

    private void Remove(AccountVm a)
    {
        var what = a.IsOffline ? $"Remove {a.Name}?" : $"Remove {a.Name}? Its saved Microsoft sign-in is deleted too; adding it again means signing in again.";
        if (MessageBox.Show(what, "AFK Client", MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
        _engine.Send(new { t = "forget", id = a.Id });
        _wanted.Remove(a.Id);
        _tokens.Remove(a.Id);
        Store.SaveTokens(_tokens);
        Config.Accounts.Remove(a.Saved);
        Accounts.Remove(a);
        RaiseCounts();
        SaveSoon();
    }

    // ---- connecting ----------------------------------------------------------------------------------------------

    private (string host, int port)? ParseAddress()
    {
        var text = Config.Address.Trim();
        if (text.Length == 0) return null;
        int port = 25565;
        var host = text;
        int colon = text.LastIndexOf(':');
        if (colon > 0 && text.IndexOf(':') == colon && int.TryParse(text[(colon + 1)..], out var p) && p is > 0 and < 65536)
        {
            host = text[..colon];
            port = p;
        }
        return (host, port);
    }

    private void Connect()
    {
        var list = Accounts.Where(a => a.IsChecked && !a.SigningIn).ToList();
        if (list.Count == 0) { Notice = "Tick the accounts to connect first."; return; }
        if (ParseAddress() is not { } addr) { Notice = "Type the server address first."; return; }

        foreach (var a in list) _wanted.Add(a.Id);
        _engine.Send(new
        {
            t = "connect",
            accounts = list.Select(a => new { id = a.Id, type = a.Saved.Type, name = a.Name }),
            server = new { host = addr.host, port = addr.port, version = Config.Version, fakeHost = string.IsNullOrWhiteSpace(Config.FakeHost) ? null : Config.FakeHost.Trim() },
            settings = EngineSettings(),
            staggerSec = Math.Max(0, Config.LoginDelaySec)
        });
        Notice = list.Count == 1 ? $"Connecting {list[0].Name}." : $"Connecting {list.Count} accounts, {Config.LoginDelaySec:0.#}s apart.";
        RememberOnline();
    }

    private void Disconnect(List<AccountVm> list)
    {
        if (list.Count == 0) { Notice = "Tick the accounts to disconnect first."; return; }
        foreach (var a in list) _wanted.Remove(a.Id);
        _engine.Send(new { t = "disconnect", ids = list.Select(a => a.Id) });
        RememberOnline();
    }

    public void DisconnectAll() => Disconnect(Accounts.ToList());

    private object EngineSettings()
    {
        static IEnumerable<object> Commands(string text, double delay) =>
            text.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).Select(l => new { text = l, delaySec = Math.Max(0, delay) });
        var c = Config;
        return new
        {
            viewDistance = Math.Clamp(c.ViewDistance, 2, 32),
            sneak = c.Sneak,
            respawn = c.Respawn,
            resourcePack = c.AcceptResourcePacks ? "accept" : "decline",
            tickPackets = true,
            antiAfk = new
            {
                enabled = c.AntiAfk.Enabled,
                look = c.AntiAfk.Look,
                swing = c.AntiAfk.Swing,
                jump = c.AntiAfk.Jump,
                crouch = c.AntiAfk.Crouch,
                minSec = Math.Max(2, c.AntiAfk.MinSec),
                maxSec = Math.Max(Math.Max(2, c.AntiAfk.MinSec), c.AntiAfk.MaxSec)
            },
            reconnect = new { enabled = c.Reconnect.Enabled, delaySec = Math.Max(3, c.Reconnect.DelaySec), maxTries = Math.Max(0, c.Reconnect.MaxTries), stopOnBan = c.Reconnect.StopOnBan },
            joinCommands = Commands(c.JoinCommands, c.JoinCommandDelaySec),
            worldCommands = Commands(c.WorldCommands, c.WorldCommandDelaySec)
        };
    }

    /// <summary>A setting was edited: save it, and hand it to the accounts already running (server changes wait for Connect).</summary>
    public void SettingsEdited()
    {
        SaveSoon();
        _applyTimer.Stop();
        _applyTimer.Start();
    }

    private void ApplySettingsToRunning()
    {
        var running = Accounts.Where(a => a.IsActive).Select(a => a.Id).ToList();
        if (running.Count > 0) _engine.Send(new { t = "settings", ids = running, settings = EngineSettings() });
    }

    private void CheckServer()
    {
        if (ParseAddress() is not { } addr) { ServerInfo = "Type the server address first."; return; }
        ServerInfo = $"Asking {addr.host}…";
        _engine.Send(new { t = "ping", req = ++_pingReq, host = addr.host, port = addr.port });
    }

    private void RememberOnline()
    {
        Config.LastOnline = [.. _wanted];
        SaveSoon();
    }

    // ---- chat ----------------------------------------------------------------------------------------------------

    private void Send()
    {
        var text = ChatInput.Trim();
        if (text.Length == 0) return;
        var ids = Accounts.Where(a => a.IsChecked && a.State == "online").Select(a => a.Id).ToList();
        if (ids.Count == 0) { Notice = "None of the ticked accounts is online."; return; }
        _engine.Send(new { t = "say", ids, text });
        ChatInput = "";
    }

    private void ToggleRepeat()
    {
        if (RepeatRunning)
        {
            _engine.Send(new { t = "repeatStop", job = "main" });
            RepeatRunning = false;
            return;
        }
        var messages = Config.RepeatMessages.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
        if (messages.Count == 0) { Notice = "Type at least one message or command to repeat."; return; }
        var ids = Accounts.Where(a => a.IsChecked).Select(a => a.Id).ToList();
        if (ids.Count == 0) { Notice = "Tick the accounts that should repeat it."; return; }
        _engine.Send(new { t = "repeat", job = "main", ids, messages, intervalSec = Math.Max(1, Config.RepeatIntervalSec), order = Config.RepeatRandom ? "random" : "cycle" });
        RepeatRunning = true;
        Notice = $"Repeating every {Math.Max(1, Config.RepeatIntervalSec):0.#}s from {ids.Count} account{(ids.Count == 1 ? "" : "s")} (only those online send).";
    }

    // The same line reaches every account on a server; it is shown once, with how many saw it.
    private readonly Dictionary<string, (ChatLine line, DateTime at)> _recent = [];

    private bool ShowLine(ChatLine l)
    {
        if (!Config.ChatCheckedOnly || l.AccountId == null) return true;
        return l.AccountIds.Any(id => Accounts.FirstOrDefault(a => a.Id == id)?.IsChecked == true);
    }

    private void AddChat(string? accountId, string text, string kind)
    {
        var now = DateTime.Now;
        var who = accountId == null ? "" : Accounts.FirstOrDefault(a => a.Id == accountId)?.Name ?? "?";
        if (kind is "player" or "system" && accountId != null)
        {
            var key = kind + "\n" + text;
            if (_recent.TryGetValue(key, out var hit) && (now - hit.at).TotalSeconds < 4 && !hit.line.AccountIds.Contains(accountId))
            {
                hit.line.AddAccount(accountId);
                return;
            }
            if (_recent.Count > 400)
                foreach (var k in _recent.Where(p => (now - p.Value.at).TotalSeconds > 4).Select(p => p.Key).ToList()) _recent.Remove(k);
            var line = new ChatLine { At = now, AccountId = accountId, Who = who, Text = text, Kind = kind };
            _recent[key] = (line, now);
            Append(line);
            return;
        }
        Append(new ChatLine { At = now, AccountId = accountId, Who = who, Text = text, Kind = kind });
    }

    private void Append(ChatLine line)
    {
        Chat.Add(line);
        while (Chat.Count > 3000) Chat.RemoveAt(0);
        ChatAdded?.Invoke(line);
    }
    public event Action<ChatLine>? ChatAdded;

    // ---- engine events -------------------------------------------------------------------------------------------

    private AccountVm? Find(JsonObject m) => m["id"]?.GetValue<string>() is { } id ? Accounts.FirstOrDefault(a => a.Id == id) : null;
    private static string Str(JsonObject m, string key) => m[key]?.ToString() ?? "";

    private void OnEngine(JsonObject m)
    {
        switch (Str(m, "t"))
        {
            case "ready":
                foreach (var a in Accounts.Where(a => !a.IsOffline))
                    if (_tokens.TryGetValue(a.Id, out var data) && data != null) _engine.Send(new { t = "tokens", id = a.Id, data });
                Usage = "0 online";
                if (_engineRestarts > 0 && _wanted.Count > 0) ReconnectWanted();
                else if (_engineRestarts == 0 && (Config.ResumeOnStart || ResumeOnce) && Config.LastOnline.Count > 0) Resume();
                break;

            case "status":
            {
                var a = Find(m);
                if (a == null) break;
                a.State = Str(m, "state");
                a.SetLabel(Str(m, "label"));
                a.SetDetail(Str(m, "detail"), m["retryAt"] is JsonValue r && r.TryGetValue<double>(out var at) ? (long)at : null);
                if (m["version"] is { } v) a.Version = v.ToString();
                if (a.State is "stopped" or "signin") { _wanted.Remove(a.Id); RememberOnline(); }
                if (a.State != "online") a.Where = "";
                if (a.State is "stopped" or "signin" && !string.IsNullOrEmpty(a.Detail)) AddChat(a.Id, $"[{a.StateLabel}] {a.Detail}", "event");
                Raise(nameof(AccountsSummary));
                break;
            }

            case "info":
            {
                var a = Find(m);
                if (a == null) break;
                if (m["name"] is { } n && !string.IsNullOrEmpty(n.ToString())) a.Name = n.ToString();
                var parts = new List<string>();
                if (m["world"] is { } w) parts.Add(w.ToString().Replace("minecraft:", ""));
                if (m["health"] is { } h) parts.Add($"♥ {h}");
                if (m["food"] is { } f) parts.Add($"food {f}");
                if (m["x"] is { } x && m["y"] is { } y && m["z"] is { } z) parts.Add($"{x}, {y}, {z}");
                a.Where = string.Join("  ·  ", parts);
                a.SetWhere(m["world"]?.ToString().Replace("minecraft:", ""), m["health"]?.ToString(), m["food"]?.ToString(),
                    m["x"] is { } cx && m["y"] is { } cy && m["z"] is { } cz ? $"{cx}, {cy}, {cz}" : null);
                break;
            }

            case "chat":
                AddChat(m["id"]?.ToString(), Str(m, "text"), Str(m, "kind"));
                break;

            case "code":
            {
                var a = Find(m);
                Code = Str(m, "userCode");
                CodeUrl = Str(m, "url");
                CodeFor = a?.Name is { } nm && nm != "New account" ? nm : "the new account";
                CodeVisible = true;
                if (Str(m, "during") == "signin")
                {
                    if (a != null) a.Detail = "Enter the code on Microsoft's page";
                    TrySetClipboard(Code);
                    OpenUrl(CodeUrl);
                }
                else
                {
                    Notice = $"{CodeFor} has to sign in to Microsoft again: open the Accounts page.";
                }
                break;
            }

            case "signedIn":
            {
                var a = Find(m);
                if (a == null) break;
                a.SigningIn = false;
                a.Name = Str(m, "name");
                a.Saved.Uuid = Str(m, "uuid");
                a.Detail = "Signed in";
                if (!Config.Accounts.Contains(a.Saved)) Config.Accounts.Add(a.Saved);
                // The same Minecraft profile twice would only kick itself; keep the newer sign-in.
                var dupe = Accounts.FirstOrDefault(o => o != a && !o.IsOffline && o.Saved.Uuid == a.Saved.Uuid);
                if (dupe != null)
                {
                    _engine.Send(new { t = "forget", id = dupe.Id });
                    _tokens.Remove(dupe.Id);
                    Config.Accounts.Remove(dupe.Saved);
                    Accounts.Remove(dupe);
                }
                CodeVisible = false;
                Notice = $"Signed in as {a.Name}.";
                RaiseCounts();
                SaveSoon();
                break;
            }

            case "signInFailed":
            {
                var a = Find(m);
                CodeVisible = false;
                Notice = $"Sign-in failed: {Str(m, "error")}";
                if (a != null)
                {
                    a.SigningIn = false;
                    if (!Config.Accounts.Contains(a.Saved)) { Accounts.Remove(a); RaiseCounts(); }
                    else a.Detail = "Sign-in failed";
                }
                break;
            }

            case "tokens":
            {
                var id = Str(m, "id");
                // Only accounts in the list keep tokens (a sign-in that was abandoned leaves nothing behind).
                if (Accounts.Any(a => a.Id == id))
                {
                    _tokens[id] = m["data"]?.DeepClone();
                    Store.SaveTokens(_tokens);
                }
                break;
            }

            case "usage":
            {
                int online = m["online"]?.GetValue<int>() ?? 0;
                Usage = $"{online} online  ·  {m["ramMb"]} MB  ·  {m["cpu"]}% CPU";
                EngineOnline = online;
                EngineRam = $"{m["ramMb"]} MB";
                EngineCpu = $"{m["cpu"]}%";
                break;
            }

            case "pingResult":
                if (m["ok"]?.GetValue<bool>() == true)
                {
                    var motd = Str(m, "motd").Replace("\n", "  ").Trim();
                    ServerInfo = $"{Str(m, "name")}  ·  {m["online"]}/{m["max"]} players  ·  {m["ms"]} ms  ·  Auto would use {Str(m, "pick")}" + (motd.Length > 0 ? $"\n{motd}" : "");
                }
                else ServerInfo = $"No answer: {Str(m, "error")}";
                break;

            case "notice":
                Notice = Str(m, "text");
                break;

            case "log":
            {
                var text = Str(m, "text");
                if (text.Length > 0) AddChat(m["id"]?.ToString(), text, "log");
                break;
            }
        }
    }

    private void OnEngineExited(string why)
    {
        if (_quitting) return;
        foreach (var a in Accounts) { a.State = "idle"; a.SetLabel("Offline"); a.Where = ""; }
        RepeatRunning = false;
        _engineRestarts++;
        if (_engineRestarts > 5)
        {
            EngineProblem = why + " It kept stopping, so it was not started again.";
            return;
        }
        Notice = why + " Starting it again.";
        var t = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        t.Tick += (_, _) => { t.Stop(); StartEngine(); };
        t.Start();
    }

    private void ReconnectWanted() => ConnectIds(_wanted.ToList());

    private void Resume()
    {
        var ids = Config.LastOnline.Where(id => Accounts.Any(a => a.Id == id)).ToList();
        if (ids.Count == 0) return;
        foreach (var id in ids) _wanted.Add(id);
        ConnectIds(ids);
        Notice = $"Reconnecting the {ids.Count} account{(ids.Count == 1 ? "" : "s")} that were online when the app closed.";
    }

    private void ConnectIds(List<string> ids)
    {
        if (ParseAddress() is not { } addr) return;
        var list = Accounts.Where(a => ids.Contains(a.Id)).ToList();
        if (list.Count == 0) return;
        _engine.Send(new
        {
            t = "connect",
            accounts = list.Select(a => new { id = a.Id, type = a.Saved.Type, name = a.Name }),
            server = new { host = addr.host, port = addr.port, version = Config.Version, fakeHost = string.IsNullOrWhiteSpace(Config.FakeHost) ? null : Config.FakeHost.Trim() },
            settings = EngineSettings(),
            staggerSec = Math.Max(0, Config.LoginDelaySec)
        });
    }

    // ---- saving and closing --------------------------------------------------------------------------------------

    public bool AnyActive => Accounts.Any(a => a.IsActive);

    public void SaveSoon() { _saveTimer.Stop(); _saveTimer.Start(); }

    public void SaveNow()
    {
        try { Store.SaveConfig(Config); } catch (Exception e) { Notice = $"Could not save settings: {e.Message}"; }
    }

    public void Shutdown()
    {
        _quitting = true;
        _saveTimer.Stop();
        Config.LastOnline = [.. _wanted];
        SaveNow();
        _engine.Dispose();
    }

    private static void TrySetClipboard(string text)
    {
        for (int i = 0; i < 3; i++)
        {
            try { Clipboard.SetText(text); return; } catch { Thread.Sleep(40); }
        }
    }

    private static void OpenUrl(string url)
    {
        if (!url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }
}
