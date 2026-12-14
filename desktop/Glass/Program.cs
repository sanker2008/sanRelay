using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.UI;
using Microsoft.UI.Composition;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Graphics;
using Windows.Storage.Streams;

namespace CodexLink.Glass;

internal static class Program
{
    [STAThread]
    static void Main()
    {
        try { Run(); }
        catch (Exception error) { Console.Error.WriteLine(error); Environment.ExitCode = 1; }
    }

    static void Run()
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        Application.Start(initialization =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            _ = new GlassApp();
        });
    }
}

public sealed partial class GlassApp : Application
{
    public GlassApp() { InitializeComponent(); }

    private Window window = null!;
    private Grid root = null!;
    private readonly StreamWriter commands = new(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    private readonly StreamReader states = new(Console.OpenStandardInput(), Encoding.UTF8);
    private readonly CancellationTokenSource closed = new();
    private string? qrData;
    private string[] adapterNames = [];
    private bool rendering;
    private T Find<T>(string name) where T : FrameworkElement => (T)root.FindName(name);

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        UnhandledException += (_, e) => Console.Error.WriteLine(e.Exception);

        using var markup = Assembly.GetExecutingAssembly().GetManifestResourceStream("Glass.Panel.xaml")
            ?? throw new InvalidOperationException("Missing panel markup");
        root = (Grid)XamlReader.Load(new StreamReader(markup).ReadToEnd());
        window = new Window { Title = "sanRelay", ExtendsContentIntoTitleBar = true, Content = root };
        if (Microsoft.UI.Composition.SystemBackdrops.DesktopAcrylicController.IsSupported())
            window.SystemBackdrop = new SilverBackdrop();
        else
            root.Background = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 237, 241, 245));
        window.SetTitleBar(Find<Grid>("TitleArea"));
        string icon = Path.Combine(AppContext.BaseDirectory, "CodexLink.ico");
        window.AppWindow.SetIcon(icon);
        window.AppWindow.TitleBar.ButtonForegroundColor = Colors.Black;
        window.AppWindow.TitleBar.ButtonBackgroundColor = Colors.Transparent;
        var dpi = GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(window)) / 96d;
        window.AppWindow.Resize(new SizeInt32((int)(790 * dpi), (int)(526 * dpi)));
        if (window.AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
        }
        foreach (string name in new[] { "Remote", "Tail", "Settings", "Refresh", "Toggle", "Copy", "Address", "Restart", "Launch" })
            Find<Microsoft.UI.Xaml.Controls.Primitives.ButtonBase>(name).Click += (_, _) => commands.WriteLine(name);
        Find<ComboBox>("Adapters").SelectionChanged += (_, _) => {
            if (!rendering) commands.WriteLine("adapter:" + Find<ComboBox>("Adapters").SelectedIndex);
        };
        window.Closed += (_, _) => closed.Cancel();
        window.Activate();
        commands.WriteLine("ready");
        _ = ReadStates();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    private async Task ReadStates()
    {
        try
        {
            while (!closed.IsCancellationRequested && await states.ReadLineAsync(closed.Token) is { } line)
            {
                if (line == "activate")
                {
                    window.AppWindow.Show();
                    if (window.AppWindow.Presenter is OverlappedPresenter presenter && presenter.State == OverlappedPresenterState.Minimized)
                        presenter.Restore();
                    window.Activate();
                    continue;
                }
                if (line == "hide") { window.AppWindow.Hide(); continue; }
                if (line == "close") break;
                using var doc = JsonDocument.Parse(line);
                await Render(doc.RootElement);
            }
        }
        catch (OperationCanceledException) when (closed.IsCancellationRequested) { }
        catch (IOException) { }
        finally { if (!closed.IsCancellationRequested) window.Close(); }
    }

    private async Task Render(JsonElement data)
    {
        string Value(string key) => data.GetProperty(key).GetString() ?? "";
        foreach (string name in new[] { "Service", "Presence", "Shared", "Hint", "Pin", "QrHint", "ActiveAdapter", "ComputerName" })
            Find<TextBlock>(name).Text = Value(name);
        foreach (string name in new[] { "Refresh", "Toggle", "Copy", "Address", "Restart", "Launch" })
            Find<Microsoft.UI.Xaml.Controls.Primitives.ButtonBase>(name).IsEnabled = data.GetProperty(name+"Enabled").GetBoolean();
        Find<Button>("Toggle").Content = Value("Toggle");
        Find<Button>("Copy").Content = Value("Copy");
        Find<HyperlinkButton>("Address").Content = Value("Address");
        var combo = Find<ComboBox>("Adapters");
        rendering = true;
        try
        {
            var names = data.GetProperty("Adapters").EnumerateArray().Select(v => v.GetString() ?? "").ToArray();
            if (!names.SequenceEqual(adapterNames)) { adapterNames = names; combo.ItemsSource = names; }
            combo.SelectedIndex = data.GetProperty("Selected").GetInt32();
            bool editable = data.GetProperty("Editable").GetBoolean();
            combo.Visibility = editable ? Visibility.Visible : Visibility.Collapsed;
            combo.IsEnabled = data.GetProperty("AdapterEnabled").GetBoolean();
            Find<TextBlock>("ActiveAdapter").Visibility = editable ? Visibility.Collapsed : Visibility.Visible;
        }
        finally { rendering = false; }
        var next = Value("Qr");
        if (qrData == next) return;
        qrData = next;
        var image = Find<Image>("Qr");
        image.Source = null;
        if (next.Length == 0) return;
        using var stream = new InMemoryRandomAccessStream();
        using (var writer = new DataWriter(stream))
        {
            writer.WriteBytes(Convert.FromBase64String(next));
            await writer.StoreAsync();
            writer.DetachStream();
        }
        stream.Seek(0);
        var bitmap = new BitmapImage();
        await bitmap.SetSourceAsync(stream);
        image.Source = bitmap;
    }
}



internal sealed class SilverBackdrop : SystemBackdrop
{
    private DesktopAcrylicController? controller;

    protected override void OnTargetConnected(ICompositionSupportsSystemBackdrop target, XamlRoot root)
    {
        base.OnTargetConnected(target, root);
        controller = new DesktopAcrylicController {
            TintColor = Windows.UI.Color.FromArgb(255, 245, 249, 253),
            TintOpacity = .38f, LuminosityOpacity = .62f,
            FallbackColor = Windows.UI.Color.FromArgb(255, 232, 238, 244)
        };
        controller.SetSystemBackdropConfiguration(GetDefaultSystemBackdropConfiguration(target, root));
        controller.AddSystemBackdropTarget(target);
    }

    protected override void OnTargetDisconnected(ICompositionSupportsSystemBackdrop target)
    {
        controller?.RemoveSystemBackdropTarget(target);
        controller?.Dispose();
        controller = null;
        base.OnTargetDisconnected(target);
    }
}
