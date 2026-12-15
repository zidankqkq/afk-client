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
        SettingsArea.AddHandler(TextBoxBase.TextChangedEvent, new TextChangedEventHandler((_, _) => _model.SettingsEdited()));
        SettingsArea.AddHandler(ToggleButton.CheckedEvent, new RoutedEventHandler((_, _) => _model.SettingsEdited()));
        SettingsArea.AddHandler(ToggleButton.UncheckedEvent, new RoutedEventHandler((_, _) => _model.SettingsEdited()));

        // New chat scrolls into view unless the list has been scrolled up to read something.
        _model.ChatAdded += _ => Dispatcher.BeginInvoke(ScrollChatIfAtEnd, DispatcherPriority.Background);

        // A note stays a few seconds, then goes.
        _noticeTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(9) };
        _noticeTimer.Tick += (_, _) => { _noticeTimer.Stop(); _model.Notice = null; };
        _model.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(MainViewModel.Notice) && _model.Notice != null) { _noticeTimer.Stop(); _noticeTimer.Start(); }
        };

        SetupTray();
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

    private static Drawing.Icon MakeIcon()
    {
        using var bmp = new Drawing.Bitmap(32, 32);
        using (var g = Drawing.Graphics.FromImage(bmp))
        {
            g.SmoothingMode = Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.TextRenderingHint = Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            using var path = new Drawing.Drawing2D.GraphicsPath();
            const int r = 8;
            path.AddArc(1, 1, r * 2, r * 2, 180, 90);
            path.AddArc(31 - r * 2, 1, r * 2, r * 2, 270, 90);
            path.AddArc(31 - r * 2, 31 - r * 2, r * 2, r * 2, 0, 90);
            path.AddArc(1, 31 - r * 2, r * 2, r * 2, 90, 90);
            path.CloseFigure();
            using var fill = new Drawing.SolidBrush(Drawing.Color.FromArgb(0x7C, 0x6C, 0xFF));
            g.FillPath(fill, path);
            using var font = new Drawing.Font("Segoe UI", 15, Drawing.FontStyle.Bold, Drawing.GraphicsUnit.Pixel);
            var size = g.MeasureString("A", font);
            g.DrawString("A", font, Drawing.Brushes.White, (32 - size.Width) / 2 + 0.5f, (32 - size.Height) / 2 + 0.5f);
        }
        return Drawing.Icon.FromHandle(bmp.GetHicon());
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
