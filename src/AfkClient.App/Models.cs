using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Windows.Input;
using System.Windows.Media;

namespace AfkClient.App;

public abstract class Observable : INotifyPropertyChanged
{
    public event PropertyChangedEventHandler? PropertyChanged;
    protected void Raise([CallerMemberName] string? name = null) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
    protected bool Set<T>(ref T field, T value, [CallerMemberName] string? name = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return false;
        field = value;
        Raise(name);
        return true;
    }
}

public sealed class Command(Action<object?> run, Func<object?, bool>? can = null) : ICommand
{
    public Command(Action run, Func<bool>? can = null) : this(_ => run(), can == null ? null : _ => can()) { }
    public event EventHandler? CanExecuteChanged
    {
        add => CommandManager.RequerySuggested += value;
        remove => CommandManager.RequerySuggested -= value;
    }
    public bool CanExecute(object? parameter) => can?.Invoke(parameter) ?? true;
    public void Execute(object? parameter) => run(parameter);
}

// ---- what is saved -------------------------------------------------------------------------------------------------

public sealed class SavedAccount
{
    public string Id { get; set; } = "";
    public string Type { get; set; } = "microsoft"; // microsoft | offline
    public string Name { get; set; } = "";
    public string? Uuid { get; set; }
    public bool Checked { get; set; } = true;
}

public sealed class AntiAfkSettings
{
    public bool Enabled { get; set; } = true;
    public bool Look { get; set; } = true;
    public bool Swing { get; set; } = true;
    public bool Jump { get; set; } = true;
    public bool Crouch { get; set; } = false;
    public double MinSec { get; set; } = 15;
    public double MaxSec { get; set; } = 45;
}

public sealed class ReconnectSettings
{
    public bool Enabled { get; set; } = true;
    public double DelaySec { get; set; } = 15;
    public int MaxTries { get; set; } = 0;
    public bool StopOnBan { get; set; } = true;
}

public sealed class AppConfig
{
    public List<SavedAccount> Accounts { get; set; } = [];

    public string Address { get; set; } = "";
    public string Version { get; set; } = "auto";
    public string FakeHost { get; set; } = "";
    public double LoginDelaySec { get; set; } = 6;

    public AntiAfkSettings AntiAfk { get; set; } = new();
    public ReconnectSettings Reconnect { get; set; } = new();
    public bool Sneak { get; set; }
    public bool Respawn { get; set; } = true;
    public bool AcceptResourcePacks { get; set; } = true;
    public int ViewDistance { get; set; } = 2;
    public string JoinCommands { get; set; } = "";
    public double JoinCommandDelaySec { get; set; } = 2;
    public string WorldCommands { get; set; } = "";
    public double WorldCommandDelaySec { get; set; } = 2;

    public string RepeatMessages { get; set; } = "";
    public double RepeatIntervalSec { get; set; } = 60;
    public bool RepeatRandom { get; set; }

    public bool ChatCheckedOnly { get; set; }
    public bool CloseToTray { get; set; } = true;
    public bool ResumeOnStart { get; set; }
    public List<string> LastOnline { get; set; } = [];
}

// ---- what is shown -------------------------------------------------------------------------------------------------

public sealed class AccountVm : Observable
{
    public AccountVm(SavedAccount saved) { Saved = saved; }
    public SavedAccount Saved { get; }

    public string Id => Saved.Id;
    public bool IsOffline => Saved.Type == "offline";
    public string TypeLabel => IsOffline ? "Offline account" : "Microsoft";
    public string TypeShort => IsOffline ? "Offline" : "Microsoft";

    public string Name
    {
        get => Saved.Name;
        set { if (Saved.Name == value) return; Saved.Name = value; Raise(); Raise(nameof(Initial)); Raise(nameof(AvatarBrush)); Raise(nameof(NameBrush)); }
    }
    public string Initial => string.IsNullOrEmpty(Name) ? "?" : Name[..1].ToUpperInvariant();

    public bool IsChecked
    {
        get => Saved.Checked;
        set { if (Saved.Checked == value) return; Saved.Checked = value; Raise(); CheckedChanged?.Invoke(this); }
    }
    public event Action<AccountVm>? CheckedChanged;

    private bool _signingIn;
    public bool SigningIn { get => _signingIn; set { if (Set(ref _signingIn, value)) Raise(nameof(StateLabel)); } }

    private string _state = "idle";
    /// <summary>idle, waiting, connecting, online, reconnecting, stopped, signin</summary>
    public string State
    {
        get => _state;
        set { if (Set(ref _state, value)) { Raise(nameof(StateBrush)); Raise(nameof(StateSoftBrush)); Raise(nameof(IsActive)); Raise(nameof(StateLabel)); } }
    }
    private string _label = "Offline";
    public string StateLabel => SigningIn ? "Signing in" : _label;
    public void SetLabel(string label) { _label = label; Raise(nameof(StateLabel)); }

    private string _detail = "";
    public string Detail { get => _detail; set { _countdown = null; Set(ref _detail, value); } }

    // The engine marks a wait as {s} and sends when it ends; the window counts it down every second.
    private string? _countdown;
    private long _until;
    public bool Counting => _countdown != null;
    public void SetDetail(string detail, long? until)
    {
        if (until is long at && detail.Contains("{s}")) { _countdown = detail; _until = at; RefreshCountdown(); }
        else Detail = detail;
    }
    public void RefreshCountdown()
    {
        if (_countdown == null) return;
        var left = Math.Max(0, (int)Math.Ceiling((_until - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) / 1000.0));
        Set(ref _detail, _countdown.Replace("{s}", left.ToString()), nameof(Detail));
    }

    private string? _version;
    public string? Version { get => _version; set => Set(ref _version, value); }

    private string _where = "";
    /// <summary>World, health and position in one line, filled while online.</summary>
    public string Where { get => _where; set { if (Set(ref _where, value) && value.Length == 0) SetWhere(null, null, null, null); } }

    // The same, one value each, for the chips on the Accounts page.
    public string? World { get; private set; }
    public string? Health { get; private set; }
    public string? Food { get; private set; }
    public string? Coords { get; private set; }
    public void SetWhere(string? world, string? health, string? food, string? coords)
    {
        World = world; Health = health; Food = food; Coords = coords;
        Raise(nameof(World)); Raise(nameof(Health)); Raise(nameof(Food)); Raise(nameof(Coords));
    }

    /// <summary>The account's own colour (from its name), on its tile and its name in chat.</summary>
    public Brush AvatarBrush => Palette.Tile(Name);
    public Brush NameBrush => Palette.Text(Name);

    /// <summary>The engine has this account running or trying to (anything but offline, stopped or waiting on sign-in).</summary>
    public bool IsActive => State is "online" or "connecting" or "reconnecting" or "waiting";

    /// <summary>The faint fill behind the state badge.</summary>
    public Brush StateSoftBrush => State switch
    {
        "online" => Res("OkSoft"),
        "connecting" or "waiting" => Res("InfoSoft"),
        "reconnecting" => Res("MediumSoft"),
        "stopped" or "signin" => Res("HighSoft"),
        _ => Res("NeutralSoft")
    };

    public Brush StateBrush => State switch
    {
        "online" => Res("Ok"),
        "connecting" or "waiting" => Res("Info"),
        "reconnecting" => Res("Medium"),
        "stopped" or "signin" => Res("High"),
        _ => Res("TextFaint")
    };

    private static Brush Res(string key) => (Brush)System.Windows.Application.Current.FindResource(key);
}

public sealed class ChatLine : Observable
{
    public required DateTime At { get; init; }
    public required string? AccountId { get; init; }
    public required string Who { get; init; }
    public required string Text { get; init; }
    public required string Kind { get; init; } // player, system, sent, event, log, notice
    public string Time => At.ToString("HH:mm:ss");

    private List<string>? _ids;
    /// <summary>Every account that saw this line (the same chat reaches all accounts on one server).</summary>
    public IReadOnlyList<string> AccountIds => _ids ??= AccountId == null ? [] : [AccountId];
    public void AddAccount(string id)
    {
        _ids ??= AccountId == null ? [] : [AccountId];
        _ids.Add(id);
        Raise(nameof(WhoLabel));
    }
    public string WhoLabel => AccountIds.Count > 1 ? $"{Who} +{AccountIds.Count - 1}" : Who;
    public Brush WhoBrush => string.IsNullOrEmpty(Who) ? Res("TextSub") : Palette.Text(Who);
    public Brush Brush => Kind switch
    {
        "sent" => Res("Accent"),
        "event" => Res("Medium"),
        "system" => Res("TextSub"),
        "log" or "notice" => Res("TextFaint"),
        _ => Res("Text")
    };
    private static Brush Res(string key) => (Brush)System.Windows.Application.Current.FindResource(key);
}

/// <summary>A colour per account, picked from its name so it stays the same between runs.</summary>
public static class Palette
{
    private static readonly (string from, string to, string text)[] Pairs =
    [
        ("#7C6CFF", "#5B8CFF", "#A99FFF"), ("#2FBF8F", "#1E9E9A", "#62D9AE"), ("#F2994A", "#E5574F", "#F7B27A"),
        ("#E25FA8", "#9B5CF6", "#EE8EC4"), ("#3EA6FF", "#2F6FE0", "#7CC2FF"), ("#D9B44A", "#C27A2C", "#E6CB7C"),
        ("#47C1D9", "#3A86C8", "#80D6E6"), ("#B66DFF", "#E0559A", "#CC9BFF")
    ];
    private static readonly Dictionary<string, (Brush tile, Brush text)> Cache = [];

    private static (string from, string to, string text) Pick(string? name)
    {
        uint h = 2166136261;
        foreach (var c in (name ?? "").ToLowerInvariant()) h = (h ^ c) * 16777619;
        return Pairs[h % (uint)Pairs.Length];
    }
    private static (Brush tile, Brush text) Get(string? name)
    {
        name ??= "";
        if (Cache.TryGetValue(name, out var b)) return b;
        var p = Pick(name);
        var tile = new LinearGradientBrush((Color)ColorConverter.ConvertFromString(p.from), (Color)ColorConverter.ConvertFromString(p.to), 45);
        var text = new SolidColorBrush((Color)ColorConverter.ConvertFromString(p.text));
        tile.Freeze(); text.Freeze();
        return Cache[name] = (tile, text);
    }
    public static Brush Tile(string? name) => Get(name).tile;
    public static Brush Text(string? name) => Get(name).text;
}
