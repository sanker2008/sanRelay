using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.VisualBasic.ApplicationServices;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        new PanelApplication().Run(args);
    }
}

internal sealed class PanelApplication : WindowsFormsApplicationBase
{
    public PanelApplication() { IsSingleInstance = true; }
    protected override void OnCreateMainForm()
    {
        MainForm = new ControlPanel(AppDomain.CurrentDomain.BaseDirectory, CommandLineArgs.Contains("--tray"), CommandLineArgs.Contains("--glass"));
    }
    protected override void OnStartupNextInstance(StartupNextInstanceEventArgs e)
    {
        e.BringToForeground = false;
        if (!e.CommandLine.Contains("--tray")) ((ControlPanel)MainForm).RestorePanel(e.CommandLine.Contains("--glass"));
        base.OnStartupNextInstance(e);
    }
}

internal sealed partial class ControlPanel : Form
{
    private const int Port = 8765;
    private static readonly Color Paper = Color.FromArgb(237, 244, 251);
    private static readonly Color Ink = Color.FromArgb(25, 36, 58);
    private static readonly Color Muted = Color.FromArgb(81, 95, 117);
    private static readonly Color Line = Color.FromArgb(224, 230, 239);
    private static readonly Color Accent = Color.FromArgb(7, 91, 181);
    private static readonly Color AccentSoft = Color.FromArgb(223, 238, 252);
    private static readonly Color Online = Color.FromArgb(24, 103, 75);
    private static readonly Color OnlineSoft = Color.FromArgb(230, 245, 237);
    private static readonly Color Error = Color.FromArgb(149, 42, 45);
    private static readonly Color StopSoft = Color.FromArgb(255, 232, 232);
    private static readonly Color CopySoft = Color.FromArgb(233, 238, 245);
    private static readonly Color Teal = Color.FromArgb(15, 102, 111);
    private static readonly Color TealSoft = Color.FromArgb(224, 246, 247);
    private static readonly Color Amber = Color.FromArgb(130, 72, 9);
    private static readonly Color AmberSoft = Color.FromArgb(255, 239, 210);
    private static readonly Color Purple = Color.FromArgb(93, 63, 165);
    private static readonly Color PurpleSoft = Color.FromArgb(241, 232, 255);
    private static readonly Regex StartupAddress = new Regex(@"http://(?<ip>\d+\.\d+\.\d+\.\d+):8765\s*$");
    private static readonly Regex PairingCode = new Regex(@"^配对码 (?<pin>[0-9]{8})\b");
    private static readonly Regex PairingRefreshUrl = new Regex(@"\Ahttp://127\.0\.0\.1:[0-9]{4,5}/connect/[a-f0-9]{48}/refresh-pairing\z");

    private readonly string project;
    private readonly string runtime;
    private readonly Label status;
    private readonly Label connection;
    private readonly Label pin;
    private readonly Label hint;
    private readonly Label placeholder;
    private readonly PictureBox qr;
    private readonly LinkLabel address;
    private readonly Button copy;
    private readonly Button refreshPin;
    private readonly ComboBox adapters;
    private readonly Label activeAdapter;
    private readonly Button toggle;
    private readonly Button launchDesktop;
    private readonly Button restartCodex;
    private readonly Label desktopStatus;
    private readonly Label computerName;
    private readonly Timer timer;

    private string currentUrl;
    private IPAddress lastAddress;
    private string lastPin;
    private DateTime logTimestamp;
    private long logLength;
    private string action;
    private DateTime deadline;
    private string problem;
    private bool desktopStarting;
    private bool pairingRefreshing;
    private bool serviceEnabled;

    private bool useGlass;

    public ControlPanel(string project, bool startInTray, bool useGlass = false)
    {
        this.useGlass = useGlass;
        this.project = project;
        runtime = Path.Combine(project, ".runtime");
        Text = "sanRelay 控制面板";
        Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Icon = appIcon ?? SystemIcons.Application;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        BackColor = Paper;
        DoubleBuffered = true;
        Paint += PaintGlass;
        ForeColor = Ink;
        Font = new Font("Microsoft YaHei UI", 10F);
        ClientSize = new Size(730, 490);

        var brandMark = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom };
        using (Stream mark = typeof(ControlPanel).Assembly.GetManifestResourceStream("CodexLink.Mark.png"))
        using (Image image = Image.FromStream(mark))
        {
            brandMark.Image = new Bitmap(image);
        }
        brandMark.BackColor = Color.Transparent;
        brandMark.SetBounds(22, 30, 30, 30);
        Controls.Add(brandMark);
        Label title = AddLabel(this, "sanRelay", 60, 22, 138, 44);
        title.Font = new Font("Segoe UI", 16F, FontStyle.Bold);
        status = AddLabel(this, "正在检查", 22, 423, 132, 28);
        status.Font = new Font(Font.FontFamily, 9F);

        var shell = new Panel { BackColor = Color.FromArgb(248, 250, 253) };
        shell.SetBounds(202, 10, 518, 470);
        Round(shell, 21);
        Controls.Add(shell);
        Label heading = AddLabel(shell, "局域网", 23, 13, 270, 42);
        heading.Font = new Font(Font.FontFamily, 20F, FontStyle.Bold);
        computerName = AddLabel(shell, "", 304, 10, 190, 42, ContentAlignment.MiddleRight);
        computerName.AccessibleName = "本机显示名称";
        computerName.UseMnemonic = false;
        computerName.AutoEllipsis = true;
        computerName.ForeColor = Muted;

        var lan = new Panel();
        var remote = new Panel();
        var settings = new Panel();
        new RemotePages(remote, settings, runtime, name => computerName.Text = name);
        var tailPage = new Panel();
        Panel[] pages = { lan, remote, tailPage, settings };
        string[] names = { "局域网", "远程访问", "Tailscale", "连接设置" };
        string[] icons = { "wifi", "world", "wifi", "settings" };
        navigation = new RadioButton[pages.Length];
        for (int i = 0; i < pages.Length; i++)
        {
            int index = i;
            Panel page = pages[i];
            page.SetBounds(24, 61, 470, 402);
            page.Visible = false;
            shell.Controls.Add(page);
            var item = new RadioButton {
                Cursor = Cursors.Hand,
                Text = names[i], AccessibleName = names[i], Appearance = Appearance.Button,
                FlatStyle = FlatStyle.Flat, TextAlign = ContentAlignment.MiddleLeft,
                Padding = new Padding(43, 0, 0, 0), UseVisualStyleBackColor = false,
                Font = new Font(Font.FontFamily, 10F), BackColor = Paper, ForeColor = Muted
            };
            item.FlatAppearance.BorderSize = 0;
            item.FlatAppearance.CheckedBackColor = Color.White;
            item.FlatAppearance.MouseOverBackColor = AccentSoft;
            item.SetBounds(14, 100 + i * 49, 174, 41);
            Round(item, 12);
            Bitmap icon = LoadNavigationIcon(icons[index]);
            item.Paint += (sender, args) => PaintNavigationIcon(args.Graphics, item, icon);
            item.Disposed += (sender, args) => icon.Dispose();
            item.CheckedChanged += (sender, args) => {
                page.Visible = item.Checked;
                item.ForeColor = item.Checked ? Accent : Muted;
                if (item.Checked) heading.Text = item.Text;
            };
            Controls.Add(item);
            navigation[i] = item;
        }
        navigation[0].Checked = true;

        var card = new Panel { BackColor = Color.White };
        card.Paint += PaintPairingSurface;
        card.SetBounds(0, 0, 470, 204);
        Round(card, 18);
        lan.Controls.Add(card);
        qr = new PictureBox { SizeMode = PictureBoxSizeMode.CenterImage, BackColor = Color.White,
            AccessibleName = "手机访问二维码" };
        qr.SetBounds(4, 6, 192, 192);
        Round(qr, 16);
        card.Controls.Add(qr);
        placeholder = AddLabel(card, "启动后显示二维码", 17, 33, 164, 140, ContentAlignment.MiddleCenter);
        placeholder.BackColor = Paper;
        placeholder.ForeColor = Muted;
        Round(placeholder, 14);
        placeholder.BringToFront();
        var scanTitle = AddLabel(card, "扫码连接", 208, 17, 238, 32);
        scanTitle.Font = new Font(Font.FontFamily, 14F, FontStyle.Bold);
        AddLabel(card, "手机和电脑需连接同一局域网", 208, 52, 244, 21).ForeColor = Muted;
        AddLabel(card, "网页配对码", 208, 91, 235, 19).ForeColor = Muted;
        pin = AddLabel(card, "—", 205, 108, 253, 43);
        pin.Font = new Font("Consolas", 23F, FontStyle.Bold);
        pin.AccessibleName = "网页配对码";
        refreshPin = AddButton(card, "刷新配对码", 206, 156, 104, 30, AccentSoft, Accent);
        refreshPin.Click += (sender, args) => RefreshPairingCode();

        var network = new Panel { BackColor = Color.White };
        network.SetBounds(0, 214, 470, 78);
        Round(network, 15);
        lan.Controls.Add(network);
        AddLabel(network, "局域网网卡", 15, 6, 84, 28).ForeColor = Muted;
        adapters = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, FlatStyle = FlatStyle.Flat,
            AccessibleName = "局域网网卡", BackColor = Color.White };
        adapters.SetBounds(107, 7, 225, 29);
        network.Controls.Add(adapters);
        activeAdapter = AddLabel(network, "", 107, 5, 226, 30);
        activeAdapter.AutoEllipsis = true;
        activeAdapter.Visible = false;
        toggle = AddButton(network, "启动服务", 347, 7, 108, 29, Accent, Color.White);
        toggle.Click += (sender, args) => ToggleService();

        address = new LinkLabel {
            Font = new Font("Consolas", 10F), LinkColor = Accent, ActiveLinkColor = Ink,
            LinkBehavior = LinkBehavior.HoverUnderline, BackColor = Color.Transparent,
            TextAlign = ContentAlignment.MiddleLeft, AccessibleName = "打开聊天网页",
        };
        AddLabel(network, "网页地址", 15, 42, 84, 28).ForeColor = Muted;
        address.SetBounds(107, 42, 235, 28);
        address.LinkClicked += (sender, args) => OpenAddress();
        network.Controls.Add(address);
        copy = AddButton(network, "复制地址", 347, 42, 108, 29, CopySoft, Muted);
        copy.Click += (sender, args) => CopyAddress();

        desktopStatus = AddLabel(lan, "共享 Codex 未连接", 3, 309, 168, 34);
        restartCodex = AddButton(lan, "重启 Codex", 179, 310, 116, 34, CopySoft, Ink);
        restartCodex.AccessibleDescription = "重启服务并重新打开共享 Codex。请等任务结束后使用。";
        restartCodex.Click += (sender, args) => OpenSharedDesktop(true);
        launchDesktop = AddButton(lan, "打开共享 Codex", 304, 310, 166, 34, Accent, Color.White);
        launchDesktop.Click += (sender, args) => OpenSharedDesktop();
        hint = AddLabel(lan, "", 3, 348, 464, 44);
        hint.Font = new Font(Font.FontFamily, 9F);
        connection = AddLabel(this, "检测连接中", 22, 451, 163, 22);
        connection.Font = new Font(Font.FontFamily, 9F);
        connection.AccessibleName = "浏览器连接状态";

        timer = new Timer { Interval = 750 };
        timer.Tick += (sender, args) => RefreshStatus();
        BuildTailPage(tailPage);
        navigation[0].Click += (sender, args) => RestorePanel();
        if (startInTray) { ShowInTaskbar = false; WindowState = FormWindowState.Minimized; }
        else if (useGlass && File.Exists(GlassExecutable)) { ShowInTaskbar = false; Opacity = 0; }
        Shown += (sender, args) => {
            StartPanel();
            if (startInTray) { Hide(); timer.Stop(); }
            else RestorePanel();
        };
        var trayMenu = new ContextMenuStrip();
        var tray = new NotifyIcon { Icon = Icon, Text = "sanRelay", ContextMenuStrip = trayMenu, Visible = true };
        bool exiting = false;
        tray.DoubleClick += (sender, args) => RestorePanel();
        trayMenu.Items.Add("打开控制面板", null, (sender, args) => RestorePanel());
        trayMenu.Items.Add("退出控制面板", null, (sender, args) => { exiting = true; Close(); });
        FormClosing += (sender, args) =>
        {
            if (exiting || args.CloseReason != CloseReason.UserClosing) return;
            args.Cancel = true;
            Hide();
            timer.Stop();
        };
        FormClosed += (sender, args) =>
        {
            CloseGlass();
            tray.Visible = false;
            tray.Dispose();
            trayMenu.Dispose();
            timer.Dispose();
            if (qr.Image != null) qr.Image.Dispose();
            brandMark.Image.Dispose();
            if (appIcon != null) appIcon.Dispose();
        };
    }

    private static void PaintGlass(object sender, PaintEventArgs e)
    {
        var bounds = ((Control)sender).ClientRectangle;
        if (bounds.Width == 0 || bounds.Height == 0) return;
        using (var wash = new LinearGradientBrush(bounds, Color.FromArgb(224, 238, 253),
            Color.FromArgb(251, 251, 255), 45F))
            e.Graphics.FillRectangle(wash, bounds);
    }

    private static Bitmap LoadNavigationIcon(string name)
    {
        using (Stream asset = typeof(ControlPanel).Assembly.GetManifestResourceStream("CodexLink.Icons." + name + ".png"))
        using (Image source = Image.FromStream(asset))
            return new Bitmap(source);
    }

    private static void PaintNavigationIcon(Graphics graphics, RadioButton item, Bitmap icon)
    {
        int size = (int)Math.Round(20 * graphics.DpiX / 96);
        int left = (item.Padding.Left - size) / 2 + 3;
        var target = new Rectangle(left, (item.Height - size) / 2, size, size);
        Color color = item.ForeColor;
        using (var tint = new ImageAttributes())
        {
            tint.SetColorMatrix(new ColorMatrix {
                Matrix00 = color.R / 255F, Matrix11 = color.G / 255F, Matrix22 = color.B / 255F
            });
            var interpolation = graphics.InterpolationMode;
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.DrawImage(icon, target, 0, 0, icon.Width, icon.Height, GraphicsUnit.Pixel, tint);
            graphics.InterpolationMode = interpolation;
        }
    }

    private static void PaintPairingSurface(object sender, PaintEventArgs e)
    {
        var bounds = ((Panel)sender).ClientRectangle;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (var wash = new LinearGradientBrush(bounds, Color.FromArgb(218, 234, 252),
            Color.FromArgb(250, 251, 255), 12F))
            e.Graphics.FillRectangle(wash, bounds);
        using (var fold = new GraphicsPath())
        {
            fold.AddBezier(bounds.Width / 2, bounds.Height, bounds.Width * 3 / 4, bounds.Height * 4 / 5,
                bounds.Width * 4 / 5, bounds.Height / 3, bounds.Width, bounds.Height / 5);
            fold.AddLine(bounds.Width, bounds.Height / 5, bounds.Width, bounds.Height);
            fold.CloseFigure();
            using (var highlight = new LinearGradientBrush(bounds, Color.FromArgb(110, 255, 255, 255),
                Color.FromArgb(110, 191, 214, 247), 55F))
                e.Graphics.FillPath(highlight, fold);
        }
    }

    private void StartPanel()
    {
        RefreshStatus();
        RefreshAdapters(PreferredAddress(ReadSnapshot<WebSnapshot>("web")));
        RefreshStatus();
        timer.Start();
        WebSnapshot previous = ReadSnapshot<WebSnapshot>("web");
        if (!serviceEnabled && File.Exists(Path.Combine(project, "runtime", "node.exe")) &&
            (previous == null || previous.enabled) && adapters.SelectedItem != null) ToggleService();
    }

    internal void RestorePanel(bool glassRequested)
    {
        if (useGlass && !glassRequested) CloseGlass();
        useGlass = glassRequested;
        RestorePanel();
    }

    internal void RestorePanel()
    {
        timer.Start();
        if (useGlass && navigation[0].Checked && OpenGlass()) return;
        ShowLegacyPanel();
    }

    private void ShowLegacyPanel()
    {
        ShowInTaskbar = true;
        Opacity = 1;
        Show();
        WindowState = FormWindowState.Normal;
        RefreshStatus();
        timer.Start();
        Activate();
    }

    private static Label AddLabel(Control parent, string text, int x, int y, int width, int height,
        ContentAlignment align = ContentAlignment.MiddleLeft)
    {
        Label label = new Label { Text = text, TextAlign = align, BackColor = Color.Transparent };
        label.SetBounds(x, y, width, height);
        parent.Controls.Add(label);
        return label;
    }

    private static Button AddButton(Control parent, string text, int x, int y, int width, int height,
        Color background, Color foreground)
    {
        Button button = new PanelButton {
            Cursor = Cursors.Hand,
            Text = text, FlatStyle = FlatStyle.Flat, UseVisualStyleBackColor = false,
            BackColor = background, ForeColor = foreground,
        };
        button.FlatAppearance.BorderSize = 0;
        button.SetBounds(x, y, width, height);
        Round(button, 8);
        parent.Controls.Add(button);
        return button;
    }

    private sealed class PanelButton : Button
    {
        public override void NotifyDefault(bool value) { base.NotifyDefault(false); }

        protected override bool ShowFocusCues { get { return false; } }

        protected override void OnPaint(PaintEventArgs e)
        {
            if (!Enabled)
            {
                e.Graphics.Clear(CopySoft);
                TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, Muted,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
                return;
            }
            base.OnPaint(e);
            if (!Focused || !base.ShowFocusCues) return;
            using (var stroke = new Pen(ForeColor) { DashStyle = DashStyle.Dot })
                e.Graphics.DrawRectangle(stroke, 4, 4, ClientSize.Width - 9, ClientSize.Height - 9);
        }
    }

    private static void Round(Control control, int radius)
    {
        using (var path = new GraphicsPath())
        {
            int diameter = radius * 2;
            path.AddArc(0, 0, diameter, diameter, 180, 90);
            path.AddArc(control.Width - diameter, 0, diameter, diameter, 270, 90);
            path.AddArc(control.Width - diameter, control.Height - diameter, diameter, diameter, 0, 90);
            path.AddArc(0, control.Height - diameter, diameter, diameter, 90, 90);
            path.CloseFigure();
            control.Region = new Region(path);
        }
    }

    private sealed class Adapter
    {
        public string Name;
        public IPAddress Address;
        public bool HasGateway;
        public override string ToString() { return Name + " · " + Address; }
    }

    private static bool IsPrivate(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork) return false;
        byte[] bytes = address.GetAddressBytes();
        return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
            (bytes[0] == 192 && bytes[1] == 168);
    }

    private static IEnumerable<Adapter> FindAdapters()
    {
        foreach (NetworkInterface network in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (network.OperationalStatus != OperationalStatus.Up) continue;
            IPInterfaceProperties properties = network.GetIPProperties();
            bool hasGateway = properties.GatewayAddresses.Any(entry =>
                entry.Address.AddressFamily == AddressFamily.InterNetwork && !entry.Address.Equals(IPAddress.Any));
            foreach (UnicastIPAddressInformation ip in properties.UnicastAddresses)
            {
                if (IsPrivate(ip.Address)) yield return new Adapter {
                    Name = network.Name, Address = ip.Address, HasGateway = hasGateway,
                };
            }
        }
    }

    private void RefreshAdapters(IPAddress preferred)
    {
        Adapter[] choices = FindAdapters().OrderByDescending(choice => choice.HasGateway &&
            !Regex.IsMatch(choice.Name, "tun|vpn|virtual", RegexOptions.IgnoreCase)).ThenByDescending(choice => choice.HasGateway)
            .Concat(new[] { new Adapter { Name = "仅本机和远程", Address = IPAddress.Loopback } }).ToArray();
        adapters.Items.Clear();
        adapters.Items.AddRange(choices);
        int index = Array.FindIndex(choices, choice => choice.Address.Equals(preferred));
        // Never substitute a different LAN interface for one that disappeared.
        adapters.SelectedIndex = index >= 0 ? index : preferred == null ? 0 : choices.Length - 1;
    }

    private IPAddress PreferredAddress(WebSnapshot web)
    {
        IPAddress saved;
        if (web != null && web.enabled && BackendRunning(web.pid))
            return IPAddress.TryParse(web.address, out saved) ? saved : IPAddress.Loopback;
        if (web != null && !String.IsNullOrEmpty(web.lastAddress))
            return IPAddress.TryParse(web.lastAddress, out saved) ? saved : IPAddress.Loopback;
        return lastAddress ?? (web == null ? null : IPAddress.Loopback);
    }

    private static string ReadSharedFile(string path)
    {
        using (FileStream file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader reader = new StreamReader(file, Encoding.UTF8))
            return reader.ReadToEnd();
    }

    private void ReadServiceLog()
    {
        FileInfo log = new FileInfo(Path.Combine(runtime, "server.log"));
        if (!log.Exists || (log.LastWriteTimeUtc == logTimestamp && log.Length == logLength)) return;
        string[] lines = ReadSharedFile(log.FullName).Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        Match header = StartupAddress.Match(lines.LastOrDefault(line => StartupAddress.IsMatch(line)) ?? "");
        lastAddress = null;
        if (header.Success) IPAddress.TryParse(header.Groups["ip"].Value, out lastAddress);
        Match newestCode = PairingCode.Match(lines.LastOrDefault() ?? "");
        lastPin = newestCode.Success ? newestCode.Groups["pin"].Value : "";
        logTimestamp = log.LastWriteTimeUtc;
        logLength = log.Length;
    }

    private IPAddress RunningAddress(WebSnapshot web)
    {
        if (web != null)
        {
            IPAddress webAddress;
            return web.ready && IPAddress.TryParse(web.address, out webAddress) &&
                IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint =>
                    endpoint.Port == Port && endpoint.Address.Equals(webAddress)) ? webAddress : null;
        }
        if (lastAddress == null) return null;
        string file = Path.Combine(runtime, "launcher.pid");
        int processId;
        if (!File.Exists(file) || !int.TryParse(ReadSharedFile(file).Trim(), out processId)) return null;
        try
        {
            using (Process launcher = Process.GetProcessById(processId))
            {
                string name = launcher.ProcessName;
                if (name != "powershell" && name != "pwsh") return null;
            }
        }
        catch (ArgumentException) { return null; }
        return IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint =>
            endpoint.Port == Port && endpoint.Address.Equals(lastAddress)) ? lastAddress : null;
    }

    private sealed class ConnectionSnapshot
    {
        public string address { get; set; }
        public int online { get; set; }
        public long updatedAt { get; set; }
    }

    private sealed class DesktopSnapshot
    {
        public int pid { get; set; }
        public int desktop { get; set; }
        public string pairingRefreshUrl { get; set; }
    }

    private sealed class WebSnapshot
    {
        public int? gatewayPid { get; set; }
        public int pid { get; set; }
        public bool enabled { get; set; }
        public bool ready { get; set; }
        public string lastAddress { get; set; }
        public string address { get; set; }
    }

    private static bool BackendRunning(int pid)
    {
        try
        {
            using (Process process = Process.GetProcessById(pid)) return process.ProcessName == "node";
        }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    private T ReadSnapshot<T>(string name) where T : class
    {
        try
        {
            string state = ReadSharedFile(Path.Combine(runtime, name + "-" + Port + ".json"));
            return new JavaScriptSerializer().Deserialize<T>(state);
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
    }

    private DesktopSnapshot ReadDesktop()
    {
        DesktopSnapshot desktop = ReadSnapshot<DesktopSnapshot>("desktop");
        return desktop != null && BackendRunning(desktop.pid) ? desktop : null;
    }

    private void RefreshConnectionStatus(IPAddress running)
    {
        int? online = null;
        if (running != null)
        {
            try
            {
                string file = Path.Combine(runtime, "connections-" + Port + ".json");
                var snapshot = new JavaScriptSerializer().Deserialize<ConnectionSnapshot>(ReadSharedFile(file));
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                if (snapshot != null && snapshot.address == running.ToString() &&
                    now - snapshot.updatedAt < 12000 && snapshot.online >= 0)
                    online = snapshot.online;
            }
            catch (IOException) { }
            catch (ArgumentException) { }
        }
        connection.Text = running == null ? "未连接浏览器" :
            !online.HasValue ? "检测连接中" : online.Value == 0 ? "未连接浏览器" : online.Value + " 个浏览器在线";

        connection.ForeColor = online > 0 ? Online : Muted;
    }

    private void RefreshStatus()
    {
        if (IsDisposed) return;
        if (glass != null && !glassReady && DateTime.UtcNow >= glassStartupDeadline)
        {
            CloseGlass();
            ShowLegacyPanel();
            return;
        }
        IPAddress running;
        WebSnapshot web = ReadSnapshot<WebSnapshot>("web");
        if (web != null && !BackendRunning(web.pid)) web = null;
        try
        {
            ReadServiceLog();
            running = RunningAddress(web);
        }
        catch (IOException) { return; }

        serviceEnabled = web == null ? running != null : web.enabled;
        if (serviceEnabled) {
            var current = adapters.SelectedItem as Adapter;
            var preferred = running ?? PreferredAddress(web);
            if (current == null || !current.Address.Equals(preferred)) RefreshAdapters(preferred);
        }
        if ((action == "start" && running != null) || (action == "stop" && !serviceEnabled))
        {
            action = null;
            problem = null;
            Adapter selected = adapters.SelectedItem as Adapter;
            RefreshAdapters(running ?? (selected == null ? null : selected.Address));
        }
        else if (action != null && action != "restart" && DateTime.UtcNow >= deadline)
        {
            problem = action == "start" ? "启动失败。请检查端口、网卡，并在「连接设置」选择 Codex 程序。" : "服务未停止，请再试一次。";
            action = null;
        }

        UpdateAddress(running == null ? null : "http://" + running + ":" + Port + "/");
        pin.Text = running != null && !String.IsNullOrEmpty(lastPin) ? lastPin : "—";
        copy.Enabled = running != null;
        address.Enabled = running != null;
        adapters.Visible = !serviceEnabled;
        adapters.Enabled = action == null;
        activeAdapter.Visible = serviceEnabled;
        activeAdapter.Text = Convert.ToString(adapters.SelectedItem);
        toggle.Enabled = action == null && (serviceEnabled || adapters.SelectedItem != null);
        toggle.Text = serviceEnabled ? "停止服务" : "启动服务";
        status.Text = action == "restart" ? "正在重启" : action == "start" ? "正在启动" : action == "stop" ? "正在停止" :
            running != null ? "运行中" : serviceEnabled ? "正在恢复" : "服务已停止";
        status.Text = "●  " + status.Text;
        status.ForeColor = running != null ? Online : Muted;
        toggle.BackColor = serviceEnabled ? StopSoft : Accent;
        toggle.ForeColor = serviceEnabled ? Error : Color.White;
        RefreshConnectionStatus(running);
        DesktopSnapshot desktop = ReadDesktop();
        refreshPin.Enabled = running != null && action == null && !pairingRefreshing && desktop != null &&
            PairingRefreshUrl.IsMatch(desktop.pairingRefreshUrl ?? "");
        bool shared = desktop != null && desktop.desktop > 0;
        desktopStatus.Text = shared ? "共享 Codex 已连接" :
            desktopStarting ? "正在打开共享 Codex…" : "共享 Codex 未连接";
        desktopStatus.ForeColor = shared ? Online : Muted;
        launchDesktop.Enabled = desktop != null && !shared && !desktopStarting && action == null;
        restartCodex.Enabled = web != null && adapters.SelectedItem != null && !desktopStarting && action == null;
        hint.ForeColor = problem == null ? Muted : Error;
        hint.Text = problem ?? (action == "restart" ? "正在重启服务并重新连接共享 Codex。" :
            shared ? (web == null ? "停止服务也会断开共享 Codex。" : "网页服务停止后，共享 Codex 仍可使用。") :
            running != null ? "原来的 Codex 已打开时，点「重启 Codex」切换到共享模式。" :
            adapters.Items.Count == 0 ? "连接 Wi-Fi 或网线后重新打开控制面板。" : "选好网卡后启动服务。");
        SendGlassState();
    }

    private async void RefreshPairingCode()
    {
        DesktopSnapshot desktop = ReadDesktop();
        string endpoint = desktop == null ? "" : desktop.pairingRefreshUrl ?? "";
        if (!PairingRefreshUrl.IsMatch(endpoint)) return;
        pairingRefreshing = true;
        problem = null;
        RefreshStatus();
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(endpoint);
            request.Method = "POST";
            request.ContentLength = 0;
            request.AllowAutoRedirect = false;
            request.Proxy = null;
            request.Timeout = 3000;
            using (var response = (HttpWebResponse)await Task.Run(() => request.GetResponse()))
            {
                if (response.StatusCode != HttpStatusCode.NoContent)
                    throw new WebException("未能刷新配对码。");
            }
        }
        catch (WebException) { problem = "配对码刷新失败，请确认服务正在运行。"; }
        finally
        {
            pairingRefreshing = false;
            RefreshStatus();
        }
    }

    private async void OpenSharedDesktop(bool restart = false)
    {
        desktopStarting = true;
        problem = null;
        try
        {
            string parameters = " -Port " + Port;
            if (restart)
            {
                var snapshot = ReadSnapshot<WebSnapshot>("web");
                if (snapshot == null || !BackendRunning(snapshot.pid)) throw new InvalidOperationException("请刷新网页服务状态后再重启。");
                if (snapshot.enabled) RefreshAdapters(PreferredAddress(snapshot));
                parameters += " -Restart -Address " + SelectedAddress();
                action = "restart";
            }
            RefreshStatus();
            string shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            string script = Quote(Path.Combine(project, "open-desktop.ps1"));
            using (Process process = Process.Start(Hidden(shell, "-NoProfile -File " + script + parameters)))
            {
                int result = await Task.Run(() => { process.WaitForExit(); return process.ExitCode; });
                switch (result)
                {
                    case 0:
                    case 22:
                        break;
                    case 20: problem = "共享后端还未就绪，请确认服务正在运行。"; break;
                    case 21: problem = "Codex 已在运行，点「重启 Codex」即可切换到共享模式。"; break;
                    case 23: problem = "找不到已安装的 Codex 桌面应用。"; break;
                    case 24: problem = "共享 Codex 未能退出，请完全关闭后重试。"; break;
                    case 25: problem = "服务已重启，共享 Codex 还未连接。"; break;
                    case 26: problem = "服务重启失败，请检查网卡和端口。"; break;
                    case 27: problem = "Windows 无法启动 Codex 桌面应用，请检查应用安装和启动别名。"; break;
                    default: problem = "未能打开共享 Codex，请再试一次。"; break;
                }
            }
        }
        catch (Exception error) { problem = error.Message; }
        finally
        {
            if (restart) action = null;
            desktopStarting = false;
            RefreshStatus();
        }
    }

    private void UpdateAddress(string url)
    {
        if (currentUrl == url) return;
        currentUrl = url;
        address.Text = url ?? "";
        copy.Text = "复制地址";
        Image previous = qr.Image;
        qr.Image = null;
        if (previous != null) previous.Dispose();
        placeholder.Text = "启动后显示二维码";
        placeholder.Visible = url == null;
        if (url == null) return;

        try
        {
            qr.Image = MakeQr(url);
        }
        catch (Exception)
        {
            placeholder.Text = "二维码暂不可用，可复制下方地址。";
            placeholder.Visible = true;
        }
    }

    private Image MakeQr(string url)
    {
        ProcessStartInfo launch = Hidden("node.exe", Quote(Path.Combine(project, "lib", "qr.mjs")) + " " + Quote(url) + " 5");
        launch.RedirectStandardOutput = true;
        using (Process process = Process.Start(launch))
        {
            string encoded = process.StandardOutput.ReadToEnd();
            process.WaitForExit();
            if (process.ExitCode != 0) throw new InvalidOperationException();
            using (MemoryStream bytes = new MemoryStream(Convert.FromBase64String(encoded)))
            using (Image image = Image.FromStream(bytes))
                return new Bitmap(image);
        }
    }

    private sealed class TailState
    {
        public int backendPid { get; set; }
        public string revision { get; set; }
        public int pid { get; set; }
        public bool enabled { get; set; }
        public string url { get; set; }
        public string message { get; set; }
    }

    private bool TailEnabled(out string revision)
    {
        var preference = ReadSnapshot<Dictionary<string, object>>("tailscale");
        object value;
        revision = preference != null && preference.TryGetValue("revision", out value) ? value as string : null;
        return preference != null && preference.TryGetValue("enabled", out value) && value is bool && (bool)value;
    }

    private static bool TailConfirmed(WebSnapshot web, TailState state, bool enabled, string revision)
    {
        return web != null && web.enabled && web.ready && state != null && web.gatewayPid == state.pid &&
            web.pid == state.backendPid && state.enabled == enabled && state.revision == revision &&
            BackendRunning(web.pid) && BackendRunning(state.pid);
    }

    private void BuildTailPage(Panel page)
    {
        string file = Path.Combine(runtime, "tailscale-" + Port + ".json");
        var card = new Panel { BackColor = Color.White };
        card.SetBounds(0, 0, 470, 204);
        card.Paint += PaintPairingSurface;
        page.Controls.Add(card);
        var image = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom, AccessibleName = "Tailscale 配对二维码" };
        image.SetBounds(6, 6, 192, 192);
        card.Controls.Add(image);
        var empty = AddLabel(card, "连接后显示二维码", 6, 6, 192, 192, ContentAlignment.MiddleCenter);
        empty.ForeColor = Muted;
        var status = AddLabel(card, "", 205, 14, 254, 42);
        status.ForeColor = Accent;
        AddLabel(card, "网页配对码", 205, 65, 245, 28).ForeColor = Muted;
        var code = AddLabel(card, "—", 205, 93, 250, 48);
        code.Font = new Font("Consolas", 23F, FontStyle.Bold);
        var change = AddButton(card, "开启 Tailscale", 205, 152, 174, 34, Accent, Color.White);
        var link = AddLabel(page, "", 6, 217, 336, 34);
        var copyLink = AddButton(page, "复制地址", 348, 217, 108, 34, CopySoft, Muted);
        var info = AddLabel(page, "", 6, 263, 455, 54);
        info.ForeColor = Muted;
        AddLabel(page, "手机和电脑需安装 Tailscale 并加入同一网络。\r\n仅向可信设备开放，关闭此入口不影响局域网和公网中继。", 6, 324, 460, 70).ForeColor = Muted;
        string shown = null;
        Action render = () => {
            if (!page.Visible) return;
            string revision;
            bool enabled = TailEnabled(out revision);
            var web = ReadSnapshot<WebSnapshot>("web");
            var state = ReadSnapshot<TailState>("tail-status");
            bool ready = currentUrl != null && TailConfirmed(web, state, enabled, revision);
            bool pending = !ready && (currentUrl != null || (web != null && web.gatewayPid.HasValue && BackendRunning(web.gatewayPid.Value)));
            string url = ready && enabled ? state.url : null;
            bool online = !String.IsNullOrEmpty(url);
            change.Text = enabled ? "关闭 Tailscale" : "开启 Tailscale";
            status.Text = pending ? (enabled ? "正在开启，等待确认" : "正在关闭，等待确认") : !enabled ? "未开启" : online ? "Tailscale 已连接" : "等待连接";
            info.Text = pending ? "等待网页服务确认，若长时间无响应请重启网页服务。" :
                !enabled ? "无需自建服务器。开启后通过 Tailscale 地址访问。" :
                !ready ? "请先在「局域网」启动网页服务。" : online ? "用手机扫码打开网页，输入上方 8 位配对码。" : state.message;
            code.Text = online ? pin.Text : "—";
            copyLink.Enabled = online;
            if (shown == url) return;
            shown = url;
            link.Text = url ?? "";
            if (image.Image != null) image.Image.Dispose();
            image.Image = null;
            if (online) {
                try { image.Image = MakeQr(url); }
                catch { empty.Text = "请复制下方地址"; }
            }
            image.Visible = image.Image != null;
            empty.Visible = !image.Visible;
        };
        change.Click += (sender, args) => {
            try {
                Directory.CreateDirectory(runtime);
                string revision;
                var preference = new { enabled = !TailEnabled(out revision), revision = Guid.NewGuid().ToString("N") };
                string temp = file + "." + preference.revision + ".tmp";
                try {
                    File.WriteAllText(temp, new JavaScriptSerializer().Serialize(preference), new UTF8Encoding(false));
                    if (File.Exists(file)) File.Replace(temp, file, null);
                    else File.Move(temp, file);
                } finally { if (File.Exists(temp)) File.Delete(temp); }
                render();
            } catch (Exception ex) { MessageBox.Show(ex.Message, "无法保存 Tailscale 设置"); }
        };
        copyLink.Click += (sender, args) => {
            try { Clipboard.SetText(link.Text); }
            catch { MessageBox.Show(link.Text, "请手动复制地址"); }
        };
        image.Visible = false;
        page.VisibleChanged += (sender, args) => render();
        timer.Tick += (sender, args) => render();
        page.Disposed += (sender, args) => { if (image.Image != null) image.Image.Dispose(); };
    }

    private ProcessStartInfo Hidden(string filename, string arguments)
    {
        var bundled = Path.Combine(project, "runtime");
        if (filename == "node.exe" && File.Exists(Path.Combine(bundled, filename))) filename = Path.Combine(bundled, filename);
        var info = new ProcessStartInfo(filename, arguments) {
            WorkingDirectory = project, UseShellExecute = false, CreateNoWindow = true,
        };
        if (Directory.Exists(bundled)) info.EnvironmentVariables["PATH"] = bundled + ";" + Environment.GetEnvironmentVariable("PATH");
        return info;
    }

    private static string Quote(string value) { return '"' + value + '"'; }

    private IPAddress SelectedAddress()
    {
        Adapter choice = adapters.SelectedItem as Adapter;
        RefreshAdapters(choice == null ? null : choice.Address);
        Adapter refreshed = adapters.SelectedItem as Adapter;
        if (choice == null || refreshed == null || !refreshed.Address.Equals(choice.Address))
            throw new InvalidOperationException("网卡地址已变化，请重新选择。");
        return refreshed.Address;
    }

    private void ToggleService()
    {
        problem = null;
        deadline = DateTime.UtcNow.AddSeconds(12);
        bool stopping = serviceEnabled;
        try
        {
            string script = stopping ? "stop.ps1" : "start.ps1";
            string parameters = " -Port " + Port;
            if (!stopping) parameters += " -Background -Address " + SelectedAddress();
            action = stopping ? "stop" : "start";
            string powerShell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            using (Process process = Process.Start(Hidden(powerShell,
                "-NoProfile -File " + Quote(Path.Combine(project, script)) + parameters))) { }
        }
        catch (Exception error)
        {
            action = null;
            problem = error.Message;
        }
        RefreshStatus();
    }

    private void OpenAddress()
    {
        if (currentUrl == null) return;
        try { Process.Start(new ProcessStartInfo(currentUrl) { UseShellExecute = true }); }
        catch (Exception error) { problem = error.Message; RefreshStatus(); }
    }

    private void CopyAddress()
    {
        if (currentUrl == null) return;
        try { Clipboard.SetText(currentUrl); copy.Text = "已复制"; }
        catch (Exception error) { problem = error.Message; RefreshStatus(); }
    }
}
