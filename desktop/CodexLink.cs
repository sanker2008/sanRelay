using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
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
    protected override void OnCreateMainForm() { MainForm = new ControlPanel(AppDomain.CurrentDomain.BaseDirectory); }
    protected override void OnStartupNextInstance(StartupNextInstanceEventArgs e)
    {
        ((ControlPanel)MainForm).RestorePanel();
        base.OnStartupNextInstance(e);
    }
}

internal sealed partial class ControlPanel : Form
{
    private const int Port = 8765;
    private static readonly Color Paper = Color.FromArgb(245, 247, 251);
    private static readonly Color Ink = Color.FromArgb(25, 36, 58);
    private static readonly Color Muted = Color.FromArgb(81, 95, 117);
    private static readonly Color Line = Color.FromArgb(224, 230, 239);
    private static readonly Color Accent = Color.FromArgb(39, 78, 195);
    private static readonly Color AccentSoft = Color.FromArgb(234, 240, 255);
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
    private readonly Button toggle;
    private readonly Button launchDesktop;
    private readonly Button restartCodex;
    private readonly Label desktopStatus;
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

    public ControlPanel(string project)
    {
        this.project = project;
        runtime = Path.Combine(project, ".runtime");
        Text = "Codex Link 控制面板";
        Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Icon = appIcon ?? SystemIcons.Application;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Paper;
        ForeColor = Ink;
        Font = new Font("Microsoft YaHei UI", 10F);
        ClientSize = new Size(500, 524);

        var brandMark = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom };
        using (Stream mark = typeof(ControlPanel).Assembly.GetManifestResourceStream("CodexLink.Mark.png"))
        using (Image image = Image.FromStream(mark))
        {
            brandMark.Image = new Bitmap(image);
        }
        brandMark.SetBounds(24, 20, 38, 38);
        Controls.Add(brandMark);

        Label title = AddLabel(this, "Codex Link", 70, 18, 284, 43);
        title.Font = new Font(Font.FontFamily, 22F, FontStyle.Bold);
        status = AddLabel(this, "正在检查", 364, 26, 112, 26, ContentAlignment.MiddleCenter);
        Round(status, 13);
        var tabs = new TabControl { AccessibleName = "连接方式与设置" };
        tabs.SetBounds(12, 68, 476, 444);
        Controls.Add(tabs);
        var lan = new TabPage("局域网") { BackColor = Paper };
        tabs.TabPages.Add(lan);
        new RemotePages(tabs, runtime);
        AddLabel(lan, "手机和电脑连到同一局域网后，扫码打开。", 9, 5, 450, 27).ForeColor = Muted;

        Panel card = new Panel { BackColor = Color.White };
        card.SetBounds(8, 38, 452, 216);
        Round(card, 14);
        lan.Controls.Add(card);
        qr = new PictureBox { SizeMode = PictureBoxSizeMode.CenterImage, AccessibleName = "手机访问二维码" };
        qr.SetBounds(12, 12, 192, 192);
        card.Controls.Add(qr);
        placeholder = AddLabel(card, "启动后显示二维码", 12, 12, 192, 192, ContentAlignment.MiddleCenter);
        placeholder.ForeColor = Muted;
        placeholder.BringToFront();
        var divider = new Panel { BackColor = Line };
        divider.SetBounds(215, 23, 1, 170);
        card.Controls.Add(divider);
        connection = AddLabel(card, "检测连接中", 232, 18, 141, 26, ContentAlignment.MiddleCenter);
        connection.AccessibleName = "浏览器连接状态";
        Round(connection, 13);
        AddLabel(card, "网页配对码", 232, 58, 184, 19).ForeColor = Muted;
        pin = AddLabel(card, "—", 229, 77, 204, 43);
        pin.Font = new Font("Consolas", 26F, FontStyle.Bold);
        pin.AccessibleName = "网页配对码";

        address = new LinkLabel {
            Font = new Font("Consolas", 9.5F), LinkColor = Accent, ActiveLinkColor = Ink,
            TextAlign = ContentAlignment.MiddleLeft, AccessibleName = "打开聊天网页",
        };
        address.SetBounds(232, 126, 208, 25);
        address.LinkClicked += (sender, args) => OpenAddress();
        card.Controls.Add(address);
        copy = AddButton(card, "复制地址", 232, 160, 99, 34, CopySoft, Muted);
        copy.Click += (sender, args) => CopyAddress();
        refreshPin = AddButton(card, "刷新配对码", 340, 160, 99, 34, TealSoft, Teal);
        refreshPin.Click += (sender, args) => RefreshPairingCode();

        AddLabel(lan, "局域网网卡", 8, 264, 254, 19).ForeColor = Muted;
        adapters = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "局域网网卡" };
        adapters.SetBounds(8, 288, 272, 31);
        lan.Controls.Add(adapters);
        toggle = AddButton(lan, "启动服务", 300, 279, 160, 39, Online, Color.White);
        toggle.Click += (sender, args) => ToggleService();
        desktopStatus = AddLabel(lan, "共享 Codex 未连接", 8, 334, 146, 25);
        desktopStatus.ForeColor = Muted;
        restartCodex = AddButton(lan, "重启 Codex", 159, 327, 128, 39, AmberSoft, Amber);
        restartCodex.AccessibleDescription = "重启服务并重新打开共享 Codex。请等任务结束后使用。";
        restartCodex.Click += (sender, args) => OpenSharedDesktop(true);
        launchDesktop = AddButton(lan, "打开共享 Codex", 300, 327, 160, 39, AccentSoft, Accent);
        launchDesktop.Click += (sender, args) => OpenSharedDesktop();
        hint = AddLabel(lan, "", 8, 374, 452, 33);
        hint.Font = new Font(Font.FontFamily, 9F);

        timer = new Timer { Interval = 750 };
        timer.Tick += (sender, args) => RefreshStatus();
        Shown += (sender, args) =>
        {
            RefreshStatus();
            RefreshAdapters(lastAddress);
            RefreshStatus();
            timer.Start();
            WebSnapshot previous = ReadSnapshot<WebSnapshot>("web");
            if (!serviceEnabled && File.Exists(Path.Combine(project,"runtime","node.exe")) &&
                (previous == null || previous.enabled) && adapters.SelectedItem != null) ToggleService();
            Activate();
        };
        var trayMenu = new ContextMenuStrip();
        var tray = new NotifyIcon { Icon = Icon, Text = "Codex Link", ContextMenuStrip = trayMenu, Visible = true };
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
            tray.Visible = false;
            tray.Dispose();
            trayMenu.Dispose();
            timer.Dispose();
            if (qr.Image != null) qr.Image.Dispose();
            brandMark.Image.Dispose();
            if (appIcon != null) appIcon.Dispose();
        };
    }

    internal void RestorePanel()
    {
        Show();
        WindowState = FormWindowState.Normal;
        RefreshStatus();
        timer.Start();
        Activate();
    }

    private static Label AddLabel(Control parent, string text, int x, int y, int width, int height,
        ContentAlignment align = ContentAlignment.MiddleLeft)
    {
        Label label = new Label { Text = text, TextAlign = align };
        label.SetBounds(x, y, width, height);
        parent.Controls.Add(label);
        return label;
    }

    private static Button AddButton(Control parent, string text, int x, int y, int width, int height,
        Color background, Color foreground)
    {
        Button button = new PanelButton {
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
        if (choices.Length > 0) adapters.SelectedIndex = Math.Max(index, 0);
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
        Match header = StartupAddress.Match(lines.FirstOrDefault() ?? "");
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
        public int pid { get; set; }
        public bool enabled { get; set; }
        public bool ready { get; set; }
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
        connection.BackColor = online > 0 ? OnlineSoft : Paper;
        connection.ForeColor = online > 0 ? Online : Muted;
    }

    private void RefreshStatus()
    {
        if (IsDisposed) return;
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
        adapters.Enabled = !serviceEnabled && action == null;
        toggle.Enabled = action == null && (serviceEnabled || adapters.SelectedItem != null);
        toggle.Text = serviceEnabled ? "停止服务" : "启动服务";
        status.Text = action == "restart" ? "正在重启" : action == "start" ? "正在启动" : action == "stop" ? "正在停止" :
            running != null ? "运行中" : serviceEnabled ? "正在恢复" : "服务已停止";
        status.BackColor = running != null ? OnlineSoft : Color.White;
        status.ForeColor = running != null ? Online : Muted;
        toggle.BackColor = serviceEnabled ? StopSoft : Online;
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
            ProcessStartInfo launch = Hidden("node.exe", Quote(Path.Combine(project, "lib", "qr.mjs")) + " " + Quote(url) + " 5");
            launch.RedirectStandardOutput = true;
            using (Process process = Process.Start(launch))
            {
                string encoded = process.StandardOutput.ReadToEnd();
                process.WaitForExit();
                if (process.ExitCode != 0) throw new InvalidOperationException();
                using (MemoryStream bytes = new MemoryStream(Convert.FromBase64String(encoded)))
                using (Image image = Image.FromStream(bytes))
                    qr.Image = new Bitmap(image);
            }
        }
        catch (Exception)
        {
            placeholder.Text = "二维码暂不可用，可复制下方地址。";
            placeholder.Visible = true;
        }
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
