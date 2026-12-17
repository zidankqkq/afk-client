using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace AfkClient.App;

public partial class App : Application
{
    private static Mutex? _single;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        RenderOptions.ProcessRenderMode = System.Windows.Interop.RenderMode.SoftwareOnly;

        string? snapshot = null, page = null;
        bool noEngine = false, minimized = false, resume = false;
        double wait = 4, width = 1320;
        for (int i = 0; i < e.Args.Length; i++)
        {
            switch (e.Args[i])
            {
                case "--snapshot" when i + 1 < e.Args.Length: snapshot = e.Args[++i]; break; // draw the window to a picture and exit
                case "--page" when i + 1 < e.Args.Length: page = e.Args[++i]; break;         // connect, chat or accounts
                case "--no-engine": noEngine = true; break;
                case "--minimized": minimized = true; break;   // open minimized, without taking focus from what is in front
                case "--resume": resume = true; break;         // reconnect the accounts that were online when it last closed
                case "--width" when i + 1 < e.Args.Length: width = double.Parse(e.Args[++i], System.Globalization.CultureInfo.InvariantCulture); break; // snapshot window width
                case "--wait" when i + 1 < e.Args.Length: wait = double.Parse(e.Args[++i], System.Globalization.CultureInfo.InvariantCulture); break; // seconds before the snapshot
            }
        }

        // One copy at a time: two would log the same accounts in twice and kick each other off.
        if (snapshot == null)
        {
            var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(Store.Folder.ToLowerInvariant())))[..16];
            _single = new Mutex(true, @"Local\AfkClient.SingleInstance." + key, out bool first);
            if (!first)
            {
                MessageBox.Show("AFK Client is already running. Look for it in the tray, by the clock.", "AFK Client", MessageBoxButton.OK, MessageBoxImage.Information);
                Shutdown();
                return;
            }
        }

        DispatcherUnhandledException += (_, args) =>
        {
            args.Handled = true;
            if (snapshot != null)
            {
                try { File.WriteAllText(Path.ChangeExtension(snapshot, ".crash.txt"), args.Exception.ToString()); } catch { }
                Shutdown(3);
                return;
            }
            MessageBox.Show(args.Exception.Message, "AFK Client", MessageBoxButton.OK, MessageBoxImage.Error);
        };

        var model = new MainViewModel();
        if (page != null) model.Page = page;
        // Snapshot pages that show the panels which otherwise need a click or a sign-in to appear.
        if (snapshot != null && page == "add") { model.Page = "accounts"; model.AddOpen = true; }
        if (snapshot != null && page == "code") { model.Page = "accounts"; model.Code = "AB12-CD34"; model.CodeFor = "the new account"; model.CodeUrl = "https://www.microsoft.com/link"; model.CodeVisible = true; }
        if (snapshot != null && page == "inventory") model.Page = "accounts"; // the first account's items are opened just before the picture
        model.ResumeOnce = resume;
        var window = new MainWindow(model);
        if (minimized)
        {
            window.ShowActivated = false;
            window.WindowState = WindowState.Minimized;
        }
        if (snapshot != null)
        {
            window.WindowStartupLocation = WindowStartupLocation.Manual;
            window.Left = -20000; window.Top = 0; window.Width = width; window.Height = 880;
            window.ShowInTaskbar = false;
        }
        window.Show();
        if (!noEngine) model.StartEngine();

        if (snapshot != null)
        {
            // Let the engine say hello and the layout settle, then draw.
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(noEngine ? 1 : wait) };
            timer.Tick += (_, _) =>
            {
                timer.Stop();
                if (page == "inventory" && model.Accounts.FirstOrDefault(a => a.HasInventory) is { } first) model.ToggleInventoryCommand.Execute(first);
                window.UpdateLayout();
                var root = (FrameworkElement)window.Content;
                var dpi = VisualTreeHelper.GetDpi(window);
                var bmp = new RenderTargetBitmap((int)(root.ActualWidth * dpi.DpiScaleX), (int)(root.ActualHeight * dpi.DpiScaleY), dpi.PixelsPerInchX, dpi.PixelsPerInchY, PixelFormats.Pbgra32);
                bmp.Render(root);
                var enc = new PngBitmapEncoder();
                enc.Frames.Add(BitmapFrame.Create(bmp));
                using (var fs = File.Create(snapshot)) enc.Save(fs);
                window.ForceClose();
            };
            timer.Start();
        }
    }
}
