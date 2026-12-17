using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Text.RegularExpressions;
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
    /// <summary>When the Disconnects page was last open; newer disconnects are counted on its tab.</summary>
    public DateTime? DisconnectsSeenAt { get; set; }
}

// ---- what is shown -------------------------------------------------------------------------------------------------

public sealed class AccountVm : Observable
{
    public AccountVm(SavedAccount saved) { Saved = saved; }
    public SavedAccount Saved { get; }

    public string Id => Saved.Id;
    public bool IsOffline => Saved.Type == "offline";
    public string TypeLabel => IsOffline ? "Offline account" : "Microsoft";
    public string TypeShort => IsOffline ? "Offline mode" : "Microsoft";

    public string Name
    {
        get => Saved.Name;
        set { if (Saved.Name == value) return; Saved.Name = value; Raise(); Raise(nameof(Initial)); }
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
        set
        {
            var was = _state;
            if (!Set(ref _state, value)) return;
            Raise(nameof(StateBrush)); Raise(nameof(IsActive)); Raise(nameof(IsOnline)); Raise(nameof(StateLabel)); Raise(nameof(DetailBrush));
            if (value == "online" && was != "online") _onlineSince = DateTime.Now;
            else if (value != "online") _onlineSince = null;
            RefreshUptime();
        }
    }
    public bool IsOnline => State == "online";

    // Drop all items: how many stacks the engine sees outside the worn armour, and whether one click already asked.
    private int? _items;
    public int? Items { get => _items; set { if (Set(ref _items, value)) { Raise(nameof(DropTip)); Raise(nameof(ItemsLabel)); } } }
    private bool _dropArmed;
    public bool DropArmed { get => _dropArmed; set { if (Set(ref _dropArmed, value)) Raise(nameof(DropTip)); } }
    public string DropTip => DropArmed ? "Click again to drop everything (worn armour stays on)"
        : Items is int n ? $"Drop all items: {n} stack{(n == 1 ? "" : "s")} (Ctrl+D drops for the ticked accounts)" : "Drop all items (Ctrl+D drops for the ticked accounts)";

    // ---- what the account carries ------------------------------------------------------------------------------
    // The engine sends [slot, name, count] per filled slot. Shown as the game lays it out: three rows of the main
    // inventory, then the hotbar, with what is worn and held in the offhand on a line of its own.
    public IReadOnlyList<InvCell> MainCells { get; private set; } = InvCell.Empty(9, 27);
    public IReadOnlyList<InvCell> HotbarCells { get; private set; } = InvCell.Empty(36, 9);
    public string Wearing { get; private set; } = "";
    public string Totals { get; private set; } = "";
    public bool HasInventory { get; private set; }
    /// <summary>Every main and hotbar slot holds something: a farm account stops picking things up.</summary>
    public bool IsFull { get; private set; }
    public string ItemsLabel => Items is int n ? (IsFull ? "Full" : n.ToString()) : "";
    public Brush ItemsBrush => IsFull ? Res("Medium") : Res("TextSub");
    public string ItemsTip => IsFull ? "Every slot is taken, so nothing more is picked up. Click to see the items." : "Stacks carried. Click to see the items.";

    private bool _expanded;
    public bool Expanded { get => _expanded; set => Set(ref _expanded, value); }

    public void SetInventory(IEnumerable<(int slot, string name, int count)> list)
    {
        var at = list.ToDictionary(x => x.slot);
        InvCell Cell(int s) => at.TryGetValue(s, out var x) ? new InvCell(s, x.name, x.count) : new InvCell(s, "", 0);
        MainCells = Enumerable.Range(9, 27).Select(Cell).ToList();
        HotbarCells = Enumerable.Range(36, 9).Select(Cell).ToList();
        var armour = new[] { 5, 6, 7, 8 }.Where(at.ContainsKey).Select(s => at[s].name).ToList();
        var parts = new List<string> { armour.Count > 0 ? "Wearing " + string.Join(", ", armour) : "Nothing worn" };
        if (at.TryGetValue(45, out var off)) parts.Add($"offhand {(off.count > 1 ? off.count + " × " : "")}{off.name}");
        Wearing = string.Join("   ·   ", parts);
        var totals = list.Where(x => x.slot >= 9).GroupBy(x => x.name).Select(g => (name: g.Key, n: g.Sum(x => x.count)))
            .OrderByDescending(t => t.n).ToList();
        Totals = totals.Count == 0 ? "Carrying nothing" : "In all: " + string.Join("   ·   ", totals.Take(8).Select(t => $"{t.n.ToString("N0", CultureInfo.CurrentCulture)} {t.name}"))
            + (totals.Count > 8 ? $"   ·   {totals.Count - 8} more kinds" : "");
        IsFull = Enumerable.Range(9, 36).All(at.ContainsKey);
        HasInventory = true;
        Raise(nameof(MainCells)); Raise(nameof(HotbarCells)); Raise(nameof(Wearing)); Raise(nameof(Totals)); Raise(nameof(HasInventory));
        Raise(nameof(IsFull)); Raise(nameof(ItemsLabel)); Raise(nameof(ItemsBrush)); Raise(nameof(ItemsTip));
    }

    public void ClearInventory()
    {
        if (!HasInventory && Items == null) return;
        MainCells = InvCell.Empty(9, 27); HotbarCells = InvCell.Empty(36, 9); Wearing = ""; Totals = "";
        HasInventory = false; IsFull = false; Items = null; Expanded = false;
        Raise(nameof(MainCells)); Raise(nameof(HotbarCells)); Raise(nameof(Wearing)); Raise(nameof(Totals)); Raise(nameof(HasInventory));
        Raise(nameof(IsFull)); Raise(nameof(ItemsLabel)); Raise(nameof(ItemsBrush)); Raise(nameof(ItemsTip));
    }

    // How long the account has been online this time; counted by the window, refreshed every second.
    private DateTime? _onlineSince;
    private string _uptime = "";
    public string Uptime => _uptime;
    public void RefreshUptime()
    {
        var text = _onlineSince is DateTime t ? FormatSpan(DateTime.Now - t) : "";
        if (text != _uptime) { _uptime = text; Raise(nameof(Uptime)); }
    }
    public static string FormatSpan(TimeSpan s) =>
        s.TotalDays >= 1 ? $"{(int)s.TotalDays}d {s.Hours}h" :
        s.TotalHours >= 1 ? $"{(int)s.TotalHours}h {s.Minutes:00}m" :
        s.TotalMinutes >= 1 ? $"{(int)s.TotalMinutes}m {s.Seconds:00}s" : $"{(int)s.TotalSeconds}s";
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
        Raise(nameof(HealthBrush)); Raise(nameof(FoodBrush));
    }

    // Colour only when it needs a look: amber at 12 and under, red at 6 and under (three hearts; too hungry to sprint).
    public Brush HealthBrush => Level(Health);
    public Brush FoodBrush => Level(Food);
    private static Brush Level(string? value) =>
        double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var x) ? x <= 6 ? Res("High") : x <= 12 ? Res("Medium") : Res("TextSub") : Res("TextSub");

    /// <summary>The line under the state: red when the account stopped for good (banned, sign-in needed).</summary>
    public Brush DetailBrush => State is "stopped" or "signin" ? Res("High") : Res("TextFaint");

    /// <summary>The engine has this account running or trying to (anything but offline, stopped or waiting on sign-in).</summary>
    public bool IsActive => State is "online" or "connecting" or "reconnecting" or "waiting";

    /// <summary>What screen readers and UI Automation call the row.</summary>
    public override string ToString() => string.IsNullOrEmpty(Detail) ? $"{Name}: {StateLabel}" : $"{Name}: {StateLabel} ({Detail})";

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

/// <summary>One line of the recent-disconnects list; the same reason for the same account again soon after is counted, not repeated.</summary>
public sealed class DisconnectVm : Observable
{
    public required string Name { get; init; }
    public required string Span { get; init; }   // "after 8.7 h online", "while connecting"
    public required string Reason { get; init; }

    private DateTime _at;
    public DateTime At { get => _at; set { if (Set(ref _at, value)) Raise(nameof(When)); } }
    public string When => At.Date == DateTime.Today ? At.ToString("HH:mm:ss") : At.ToString("MMM d  HH:mm");

    private DateTime _first;
    public DateTime First { get => _first; set => Set(ref _first, value); }

    private int _count = 1;
    public int Count { get => _count; set { if (Set(ref _count, value)) Raise(nameof(CountLabel)); } }
    public string CountLabel => Count > 1 ? $"×{Count}" : "";

    // A kick that stops the account for good (the engine does not come back after these) is red; the rest stay grey.
    private static readonly Regex Final = new(@"\bbann?ed\b|blacklist|white-?list|logged in from another location|duplicate_login|invalid session|failed to verify", RegexOptions.IgnoreCase);
    public Brush ReasonBrush => (Brush)System.Windows.Application.Current.FindResource(Final.IsMatch(Reason) ? "High" : "TextSub");

    public override string ToString() => $"{When} {Name} {Span}: {Reason}{(Count > 1 ? $" ({Count} times)" : "")}";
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
    private List<string>? _names;
    /// <summary>Every account that saw this line (the same chat reaches all accounts on one server).</summary>
    public IReadOnlyList<string> AccountIds => _ids ??= AccountId == null ? [] : [AccountId];
    public void AddAccount(string id, string name)
    {
        _ids ??= AccountId == null ? [] : [AccountId];
        _ids.Add(id);
        (_names ??= [Who]).Add(name);
        Raise(nameof(WhoTip));
    }
    /// <summary>The first account that saw the line; the others are named on hover.</summary>
    public string WhoLabel => Who;
    public string WhoTip => _names is { Count: > 1 } n ? "Seen by " + string.Join(", ", n) : Who;
    public Brush Brush => Kind switch
    {
        "sent" => Res("Accent"),
        "event" => Res("Medium"),
        "system" => Res("TextSub"),
        "log" or "notice" => Res("TextFaint"),
        _ => Res("Text")
    };
    /// <summary>What screen readers and UI Automation call the line.</summary>
    public override string ToString() => $"{Time} {Who}: {Text}";
    private static Brush Res(string key) => (Brush)System.Windows.Application.Current.FindResource(key);
}

/// <summary>One inventory slot as the Accounts page shows it.</summary>
public sealed class InvCell(int slot, string name, int count)
{
    public int Slot { get; } = slot;
    public string Name { get; } = name;
    public int Count { get; } = count;
    public bool Filled => Count > 0;
    public string CountLabel => Count > 1 ? Count.ToString(CultureInfo.CurrentCulture) : "";
    public string Tip => Filled ? (Count > 1 ? $"{Count} × {Name}" : Name) : "Empty";
    public override string ToString() => Filled ? $"Slot {Slot}: {Tip}" : $"Slot {Slot}: empty";
    public static IReadOnlyList<InvCell> Empty(int first, int count) => Enumerable.Range(first, count).Select(s => new InvCell(s, "", 0)).ToList();
}
