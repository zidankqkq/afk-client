using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using Drawing = System.Drawing;

namespace AfkClient.App;

public partial class MainWindow : Window
{
    private readonly MainViewModel _model;
    private Forms.NotifyIcon? _tray;
    private bool _reallyClose;
    private bool _toldAboutTray;
    private readonly DispatcherTimer _noticeTimer;

    public MainWindow(MainViewModel model)
    {
        InitializeComponent();
        _model = model;
        DataContext = model;
        StateChanged += (_, _) => ApplyWindowState();
        Closing += OnClosing;

        // Any edit in the settings is saved, and handed to the accounts already running.
        // (The server bar and the repeat lines are saved the same way.)
        foreach (var area in new UIElement[] { SettingsArea, ServerArea, RepeatArea })
        {
            area.AddHandler(TextBoxBase.TextChangedEvent, new TextChangedEventHandler((_, _) => _model.SettingsEdited()));
            area.AddHandler(ToggleButton.CheckedEvent, new RoutedEventHandler((_, _) => _model.SettingsEdited()));
            area.AddHandler(ToggleButton.UncheckedEvent, new RoutedEventHandler((_, _) => _model.SettingsEdited()));
            area.AddHandler(Selector.SelectionChangedEvent, new SelectionChangedEventHandler((_, _) => _model.SettingsEdited()));
        }

        // New chat scrolls into view unless the list has been scrolled up to read something.
        _model.ChatAdded += _ => Dispatcher.BeginInvoke(ScrollChatIfAtEnd, DispatcherPriority.Background);

        // A note stays a few seconds, then goes.
        _noticeTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(9) };
        _noticeTimer.Tick += (_, _) => { _noticeTimer.Stop(); _model.Notice = null; };
        _model.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(MainViewModel.Notice) && _model.Notice != null) { _noticeTimer.Stop(); _noticeTimer.Start(); }
            if (e.PropertyName is nameof(MainViewModel.OnlineCount) or nameof(MainViewModel.AccountsSummary)) ShowCountInTitle();
        };

        SetupTray();
        PreviewKeyDown += OnShortcut;
        AccountsPage.LayoutUpdated += (_, _) => FitTable();
    }

    // The account table takes the height the Accounts page has left once everything above it and the chat's least
    // height are taken; past that it scrolls. So an open inventory, or many accounts, never pushes the chat away.
    private void FitTable()
    {
        if (AccountsPage.ActualHeight <= 0) return;
        double others = 0;
        foreach (FrameworkElement child in AccountsPage.Children)
        {
            if (child == TableCard || child == ChatCard || child.Visibility != Visibility.Visible) continue;
            others += child.ActualHeight + child.Margin.Top + child.Margin.Bottom;
        }
        double chrome = TableCard.ActualHeight - AccountTable.ActualHeight + TableCard.Margin.Top;
        double room = AccountsPage.ActualHeight - others - chrome - ChatCard.MinHeight - ChatCard.Margin.Top;
        double max = Math.Max(150, Math.Floor(room));
        if (Math.Abs(AccountTable.MaxHeight - max) > 1) AccountTable.MaxHeight = max;
    }

    // Ctrl+1, 2, 3 open the pages; Ctrl+F finds in chat; Ctrl+D drops the ticked accounts' items (pressed twice);
    // Escape leaves the chat search.
    private void OnShortcut(object sender, System.Windows.Input.KeyEventArgs e)
    {
        var ctrl = (System.Windows.Input.Keyboard.Modifiers & System.Windows.Input.ModifierKeys.Control) != 0;
        if (ctrl && e.Key is System.Windows.Input.Key.D1 or System.Windows.Input.Key.NumPad1) { _model.Page = "accounts"; e.Handled = true; }
        else if (ctrl && e.Key is System.Windows.Input.Key.D2 or System.Windows.Input.Key.NumPad2) { _model.Page = "disconnects"; e.Handled = true; }
        else if (ctrl && e.Key is System.Windows.Input.Key.D3 or System.Windows.Input.Key.NumPad3) { _model.Page = "settings"; e.Handled = true; }
        else if (ctrl && e.Key == System.Windows.Input.Key.D && !e.IsRepeat) { _model.Page = "accounts"; _model.DropTicked(); e.Handled = true; }
        else if (ctrl && e.Key == System.Windows.Input.Key.F)
        {
            _model.Page = "accounts";
            Dispatcher.BeginInvoke(() => { ChatSearchBox.Focus(); ChatSearchBox.SelectAll(); }, DispatcherPriority.Input);
            e.Handled = true;
        }
        else if (e.Key == System.Windows.Input.Key.Escape && ChatSearchBox.IsKeyboardFocused) { _model.ChatSearch = ""; ChatInputBox.Focus(); e.Handled = true; }
    }

    // The taskbar and the tray icon say how many are online, so a glance is enough.
    private void ShowCountInTitle()
    {
        int online = _model.OnlineCount, all = _model.Accounts.Count;
        Title = online > 0 ? $"AFK Client · {online} online" : "AFK Client";
        if (_tray != null) _tray.Text = all > 0 ? $"AFK Client: {online} of {all} online" : "AFK Client";
    }

    private ScrollViewer? _chatScroll;
    private void ScrollChatIfAtEnd()
    {
        _chatScroll ??= FindScroll(ChatList);
        if (_chatScroll == null) return;
        if (_chatScroll.VerticalOffset >= _chatScroll.ScrollableHeight - 40) _chatScroll.ScrollToEnd();
    }

    private static ScrollViewer? FindScroll(DependencyObject d)
    {
        if (d is ScrollViewer s) return s;
        for (int i = 0; i < System.Windows.Media.VisualTreeHelper.GetChildrenCount(d); i++)
            if (FindScroll(System.Windows.Media.VisualTreeHelper.GetChild(d, i)) is { } found) return found;
        return null;
    }

    // ---- tray ----------------------------------------------------------------------------------------------------

    private void SetupTray()
    {
        _tray = new Forms.NotifyIcon { Text = "AFK Client", Icon = MakeIcon(), Visible = false };
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("Open", null, (_, _) => ShowFromTray());
        menu.Items.Add("Disconnect all", null, (_, _) => _model.DisconnectAll());
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Quit (disconnects everything)", null, (_, _) => { _reallyClose = true; Close(); });
        _tray.ContextMenuStrip = menu;
        _tray.DoubleClick += (_, _) => ShowFromTray();
    }

    private void ShowFromTray()
    {
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        if (_tray != null) _tray.Visible = false;
    }

    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (!_reallyClose && _model.Config.CloseToTray && _model.AnyActive)
        {
            e.Cancel = true;
            Hide();
            if (_tray != null)
            {
                _tray.Visible = true;
                if (!_toldAboutTray)
                {
                    _toldAboutTray = true;
                    _tray.ShowBalloonTip(4000, "AFK Client is still running", "Your accounts stay online. Right-click this icon to open it or quit.", Forms.ToolTipIcon.Info);
                }
            }
            TrimMemory();
            return;
        }
        _model.Shutdown();
        if (_tray != null) { _tray.Visible = false; _tray.Dispose(); _tray = null; }
    }

    /// <summary>Closes for real, skipping the tray (used by the snapshot run).</summary>
    public void ForceClose()
    {
        _reallyClose = true;
        Close();
    }

    // A hidden window needs little of its memory; hand it back to Windows until it is opened again.
    [DllImport("psapi.dll")] private static extern bool EmptyWorkingSet(IntPtr process);
    private static void TrimMemory()
    {
        try
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            EmptyWorkingSet(System.Diagnostics.Process.GetCurrentProcess().Handle);
        }
        catch { }
    }

    // The app's own icon (app.ico) at the size the tray uses on this screen.
    private static Drawing.Icon MakeIcon()
    {
        using var stream = Application.GetResourceStream(new Uri("pack://application:,,,/app.ico")).Stream;
        return new Drawing.Icon(stream, Forms.SystemInformation.SmallIconSize);
    }

    // ---- window frame --------------------------------------------------------------------------------------------

    private void ApplyWindowState()
    {
        bool max = WindowState == WindowState.Maximized;
        Root.BorderThickness = max ? new Thickness(0) : new Thickness(1);
        Root.Padding = max ? new Thickness(7) : new Thickness(0);
        MaxButton.Content = max ? "" : "";
    }

    private void Minimize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void Maximize_Click(object sender, RoutedEventArgs e) => WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;
    private void Close_Click(object sender, RoutedEventArgs e) => Close();
    private void DismissNotice_Click(object sender, RoutedEventArgs e) => _model.Notice = null;
}
