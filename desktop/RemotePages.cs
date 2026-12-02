using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

internal sealed partial class ControlPanel
{
    private sealed class RemotePages
    {
        private sealed class Phone
        {
            public string id { get; set; }
            public string name { get; set; }
            public long added { get; set; }
            public long? lastSeenAt { get; set; }

            public string DisplayName { get { return String.IsNullOrEmpty(name) ? "手机 " + id.Substring(id.Length - 4) : name; } }
            public string LastSeenText
            {
                get { return "最近连接  " + (lastSeenAt.HasValue ? LocalDate(lastSeenAt.Value) : "暂无记录"); }
            }
            public string PairedText { get { return "配对时间  " + LocalDate(added); } }
            private static string LocalDate(long timestamp)
            {
                return DateTimeOffset.FromUnixTimeMilliseconds(timestamp).ToLocalTime().ToString("yyyy/MM/dd HH:mm");
            }
        }

        private sealed class Snapshot
        {
            public bool enabled { get; set; }
            public bool online { get; set; }
            public string image { get; set; }
            public string url { get; set; }
            public string code { get; set; }
            public Phone[] phones { get; set; }
        }

        private sealed class Settings
        {
            public string computerName { get; set; }
            public string relayOrigin { get; set; }
            public bool relayDisabled { get; set; }
            public string codexExe { get; set; }
            public string agyNetworkMode { get; set; }
        }

        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly System.Threading.SemaphoreSlim requests = new System.Threading.SemaphoreSlim(1, 1);
        private readonly Timer poll = new Timer { Interval = 1500 };
        private readonly Panel remote;
        private readonly PictureBox qr = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom, AccessibleName = "远程配对二维码" };
        private readonly Panel phones = new Panel { AutoScroll = true, BackColor = Color.White, AccessibleName = "已配对手机" };
        private const int PhoneRowHeight = 50;
        private readonly Dictionary<string, Label> lastSeenLabels = new Dictionary<string, Label>();
        private Phone[] displayedPhones = new Phone[0];
        private readonly Label status;
        private readonly Label statusHint;
        private readonly Label feedback;
        private readonly Panel pairing;
        private readonly Panel pairIdle;
        private readonly Panel pairScan;
        private readonly Panel pairConfirm;
        private readonly Label pairHint;
        private readonly Label code;
        private readonly Panel deviceCard;
        private readonly Label deviceTitle;
        private readonly Label noDevices;
        private readonly Button toggle;
        private readonly Button invite;
        private readonly Button copy;
        private readonly Button approve;
        private readonly string runtime;
        private Snapshot state;
        private bool changingRemote;
        private string lastImage;

        public RemotePages(Panel remote, Panel config, string runtime, Action<string> showComputerName)
        {
            this.runtime = runtime;
            this.remote = remote;
            Panel connectionCard = AddRemoteCard(remote, 0, 60);
            status = AddSectionTitle(connectionCard, "正在检查服务…", 14, 8, 258);
            statusHint = AddLabel(connectionCard, "", 14, 31, 260, 22);
            statusHint.ForeColor = Muted;
            toggle = AddButton(connectionCard, "开启远程访问", 294, 13, 128, 34, Online, Color.White);
            toggle.Click += async (sender, args) => await Update(state != null && state.enabled ? "/disable" : "/enable");

            pairing = AddRemoteCard(remote, 68, 76);
            pairIdle = new Panel { Dock = DockStyle.Fill };
            pairing.Controls.Add(pairIdle);
            AddSectionTitle(pairIdle, "配对新手机", 14, 13, 260);
            pairHint = AddLabel(pairIdle, "开启远程访问后可以配对手机。", 14, 37, 270, 26);
            pairHint.ForeColor = Muted;
            invite = AddButton(pairIdle, "生成二维码", 294, 21, 128, 34, Accent, Color.White);
            invite.Click += async (sender, args) => await Update("/invite");

            pairScan = new Panel { Dock = DockStyle.Fill, Visible = false };
            pairing.Controls.Add(pairScan);
            qr.SetBounds(12, 12, 160, 160);
            pairScan.Controls.Add(qr);
            AddSectionTitle(pairScan, "用手机相机扫码", 188, 25, 226);
            AddLabel(pairScan, "二维码 3 分钟内有效。\n扫码后在这台电脑上确认。", 188, 53, 230, 49).ForeColor = Muted;
            copy = AddButton(pairScan, "复制配对链接", 188, 115, 122, 33, CopySoft, Muted);
            copy.Click += (sender, args) =>
            {
                try
                {
                    Clipboard.SetText(state.url);
                    ShowFeedback("已复制配对链接。", Online);
                }
                catch (System.Runtime.InteropServices.ExternalException)
                {
                    ShowFeedback("复制失败，请再试一次。", Error);
                }
            };

            pairConfirm = new Panel { Dock = DockStyle.Fill, Visible = false };
            pairing.Controls.Add(pairConfirm);
            AddSectionTitle(pairConfirm, "核对手机上的数字", 14, 12, 260);
            code = AddLabel(pairConfirm, "", 14, 39, 208, 49);
            code.Font = new Font("Consolas", 29F, FontStyle.Bold);
            code.ForeColor = Accent;
            AddLabel(pairConfirm, "数字一致时，允许这部手机。", 14, 90, 260, 25).ForeColor = Muted;
            approve = AddButton(pairConfirm, "允许这部手机", 270, 63, 152, 35, Accent, Color.White);
            approve.Click += async (sender, args) => await Update("/approve/" + state.code);

            deviceCard = AddRemoteCard(remote, 172, 104);
            deviceTitle = AddSectionTitle(deviceCard, "已配对手机", 14, 9, 282);
            noDevices = AddLabel(deviceCard, "暂无已配对的手机。", 14, 41, 282, 43);
            noDevices.ForeColor = Muted;
            phones.SetBounds(14, 36, 442, 60);
            phones.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            deviceCard.Controls.Add(phones);
            feedback = AddLabel(remote, "", 16, 392, 436, 24);
            feedback.AccessibleRole = AccessibleRole.StatusBar;
            RenderRemote();
            status.Text = "正在检查服务…";
            statusHint.Text = "";

            BuildSettings(config, showComputerName);

            remote.VisibleChanged += async (sender, args) =>
            {
                if (remote.Visible)
                {
                    poll.Start();
                    await Update("/status");
                }
                else poll.Stop();
            };
            poll.Tick += async (sender, args) => await Update("/status");
            remote.Disposed += (sender, args) =>
            {
                poll.Dispose();
                if (qr.Image != null) qr.Image.Dispose();
            };
        }

        private static Panel AddRemoteCard(Control parent, int top, int height)
        {
            var card = new Panel { BackColor = Color.White };
            card.SetBounds(0, top, 470, height);
            Round(card, 12);
            parent.Controls.Add(card);
            return card;
        }

        private static Label AddSectionTitle(Control parent, string text, int x, int y, int width)
        {
            Label label = AddLabel(parent, text, x, y, width, 25);
            label.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold);
            return label;
        }

        private void ShowFeedback(string message, Color color)
        {
            feedback.Text = message;
            feedback.ForeColor = color;
        }

        private Control CreatePhoneRow(Phone phone)
        {
            var row = new TableLayoutPanel { Dock = DockStyle.Top, Height = PhoneRowHeight, ColumnCount = 3,
                RowCount = 2, BackColor = Color.White, Margin = Padding.Empty };
            row.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
            row.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 42));
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 48));
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 10));
            var cell = new Panel { Dock = DockStyle.Fill, Margin = Padding.Empty };
            var name = new Label { Text = phone.DisplayName, Dock = DockStyle.Fill, AutoEllipsis = true,
                TextAlign = ContentAlignment.MiddleLeft, ForeColor = Ink, TabStop = true };
            var input = new TextBox { MaxLength = 64, Visible = false, AccessibleName = "手机备注",
                Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Top };
            cell.Controls.Add(name);
            cell.Controls.Add(input);
            cell.Resize += (s, e) => input.SetBounds(0, Math.Max(0, (cell.Height - input.PreferredHeight) / 2),
                Math.Max(1, cell.Width - 6), input.PreferredHeight);
            var lastSeen = new Label { Text = phone.LastSeenText, Dock = DockStyle.Fill, Margin = Padding.Empty,
                ForeColor = Accent, TextAlign = ContentAlignment.BottomLeft };
            var paired = new Label { Text = phone.PairedText, Dock = DockStyle.Fill, Margin = Padding.Empty,
                ForeColor = Muted, TextAlign = ContentAlignment.TopLeft };
            lastSeenLabels.Add(phone.id, lastSeen);
            Action edit = () => {
                if (changingRemote || state == null || input.Visible) return;
                input.Text = phone.DisplayName;
                input.Show(); input.BringToFront(); input.Focus(); input.SelectAll();
            };
            name.DoubleClick += (s, e) => edit();
            lastSeen.DoubleClick += (s, e) => edit();
            paired.DoubleClick += (s, e) => edit();
            row.DoubleClick += (s, e) => edit();
            name.KeyDown += (s, e) => { if (e.KeyCode == Keys.F2 || e.KeyCode == Keys.Enter) edit(); };
            input.KeyDown += async (s, e) => {
                if (e.KeyCode != Keys.Enter && e.KeyCode != Keys.Escape) return;
                e.SuppressKeyPress = true;
                string value = input.Text.Trim();
                input.Hide();
                name.Focus();
                if (e.KeyCode == Keys.Enter && value != phone.DisplayName && value != (phone.name ?? ""))
                    await Update("/rename/" + phone.id, value);
            };
            input.Leave += (s, e) => input.Hide();
            var remove = new LinkLabel { Text = "删除", AccessibleName = "删除 " + phone.DisplayName,
                Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleRight, LinkColor = Error,
                ActiveLinkColor = Error, LinkBehavior = LinkBehavior.HoverUnderline };
            remove.LinkClicked += async (s, e) => {
                if (changingRemote || state == null) return;
                if (MessageBox.Show(remote.FindForm(), "删除后，这部手机需要重新配对。", "删除「" + phone.DisplayName + "」？",
                    MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.OK)
                    await Update("/revoke/" + phone.id);
            };
            row.Controls.Add(cell, 0, 0);
            row.SetRowSpan(cell, 2);
            row.Controls.Add(lastSeen, 1, 0);
            row.Controls.Add(paired, 1, 1);
            row.Controls.Add(remove, 2, 0);
            row.SetRowSpan(remove, 2);
            return row;
        }

        private void RenderRemote()
        {
            bool enabled = state != null && state.enabled;
            bool online = state != null && state.online;
            status.Text = state == null ? "远程服务暂不可用" : !enabled ? "远程访问已关闭" :
                online ? "中继已连接" : "正在连接中继…";
            status.ForeColor = online ? Online : Muted;
            statusHint.Text = state == null ? "请在「连接设置」填写中继地址并启动网页服务。" :
                online ? "已配对手机可从公网连接。" : !enabled ? "关闭期间保留已配对的手机。" : "连接成功后即可配对手机。";
            toggle.Text = enabled ? "关闭远程访问" : "开启远程访问";
            toggle.BackColor = enabled ? StopSoft : Online;
            toggle.ForeColor = enabled ? Error : Color.White;
            toggle.Enabled = state != null && !changingRemote;

            bool confirming = online && !String.IsNullOrEmpty(state.code);
            bool scanning = online && !confirming && !String.IsNullOrEmpty(state.image);
            bool pairHadFocus = pairing.ContainsFocus;
            invite.Enabled = online && !changingRemote;
            copy.Enabled = scanning && !String.IsNullOrEmpty(state.url) && !changingRemote;
            approve.Enabled = confirming && !changingRemote;
            pairHint.Text = online ? "生成二维码，手机扫码后在这里确认。" :
                "远程访问连接后即可配对手机。";
            code.Text = confirming ? state.code : "";
            UpdateCodeImage(scanning ? state.image : null);
            pairIdle.Visible = !scanning && !confirming;
            pairScan.Visible = scanning;
            pairConfirm.Visible = confirming;
            Panel current = confirming ? pairConfirm : scanning ? pairScan : pairIdle;
            if (pairing.Controls[0] != current) current.BringToFront();
            int height = scanning ? 184 : confirming ? 128 : 76;
            if (pairing.Height != height)
            {
                Region previous = pairing.Region;
                pairing.Height = height;
                Round(pairing, 12);
                if (previous != null) previous.Dispose();
            }
            deviceCard.Top = pairing.Bottom + 12;
            if (pairHadFocus && !pairing.ContainsFocus)
            {
                Button next = confirming ? approve : scanning ? copy : invite;
                if (next.Enabled) next.Focus();
            }

            Phone[] paired = state == null ? displayedPhones : state.phones;
            if (!displayedPhones.Select(p => new { p.id, p.name }).SequenceEqual(paired.Select(p => new { p.id, p.name })))
            {
                phones.SuspendLayout();
                lastSeenLabels.Clear();
                while (phones.Controls.Count > 0) phones.Controls[0].Dispose();
                foreach (var phone in paired.Reverse()) phones.Controls.Add(CreatePhoneRow(phone));
                phones.ResumeLayout(true);
            }
            else
            {
                foreach (var phone in paired)
                    lastSeenLabels[phone.id].Text = phone.LastSeenText;
            }
            displayedPhones = paired;
            int cardHeight = Math.Min(44 + Math.Max(1, paired.Length) * PhoneRowHeight, Math.Max(100, 374 - deviceCard.Top));
            if (deviceCard.Height != cardHeight)
            {
                var previous = deviceCard.Region;
                deviceCard.Height = cardHeight;
                Round(deviceCard, 12);
                if (previous != null) previous.Dispose();
            }
            feedback.Top = deviceCard.Bottom + 4;
            deviceTitle.Text = "已配对手机（" + paired.Length + "）";
            phones.Enabled = state != null && !changingRemote;
            phones.Visible = paired.Length > 0;
            noDevices.Visible = paired.Length == 0;
        }

        private void UpdateCodeImage(string source)
        {
            if (source == lastImage) return;
            Image image = null;
            if (source != null)
                using (var bytes = new MemoryStream(Convert.FromBase64String(source.Split(',')[1])))
                using (var decoded = Image.FromStream(bytes)) image = new Bitmap(decoded);
            Image previous = qr.Image;
            qr.Image = image;
            lastImage = source;
            if (previous != null) previous.Dispose();
        }

        private static TextBox AddPathField(Panel parent, string name, int x, int y, int width)
        {
            var surface = new Panel { BackColor = Paper };
            surface.SetBounds(x, y, width, 34);
            Round(surface, 9);
            parent.Controls.Add(surface);
            var field = new TextBox { AccessibleName = name, BorderStyle = BorderStyle.None,
                BackColor = Paper, ForeColor = Ink };
            field.SetBounds(10, 6, width - 20, 22);
            surface.Controls.Add(field);
            surface.Click += (sender, args) => field.Focus();
            return field;
        }

        private static Uri ParseRelayAddress(string address)
        {
            Uri uri;
            if (!Uri.TryCreate(address, UriKind.Absolute, out uri) || uri.Scheme != "https" ||
                String.IsNullOrEmpty(uri.Host) || uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" ||
                uri.Query.Length != 0 || uri.Fragment.Length != 0)
                throw new ArgumentException("请输入 HTTPS 中继根地址。");
            return uri;
        }

        private static async Task TestRelayConnection(Uri origin)
        {
            using (var handler = new HttpClientHandler {
                AllowAutoRedirect = false, UseCookies = false,
                SslProtocols = System.Security.Authentication.SslProtocols.Tls12
            })
            using (var client = new HttpClient(handler))
            {
                client.Timeout = TimeSpan.FromSeconds(8);
                client.MaxResponseContentBufferSize = 32768;
                var probe = new Uri(origin, "/link/00000000000000000000000000000000/pair");
                using (var response = await client.GetAsync(probe).ConfigureAwait(false))
                {
                    if (response.StatusCode != HttpStatusCode.OK)
                        throw new InvalidOperationException("中继入口返回 HTTP " + (int)response.StatusCode + "，请检查地址和反向代理。");
                    string page = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (!page.Contains("Codex Link") || !page.Contains("./pair.js"))
                        throw new InvalidOperationException("地址可达，但未识别到 Codex Link 配对页。");
                }
            }
        }

        private void BuildSettings(Panel config, Action<string> showComputerName)
        {
            const string instructions = "修改中继后需重启网页服务。修改 Codex 路径后需重启共享后端。";
            const string systemNetwork = "沿用电脑的网络配置，可直连或使用已配置的代理。";
            const string proxyNetwork = "当前无法核验代理出口。手机可浏览会话，发送和新建会被拦截。";
            string file = Path.Combine(runtime, "settings.json");
            Panel surface = AddRemoteCard(config, 0, 397);
            AddSectionTitle(surface, "服务配置", 16, 10, 402);
            const string relayCaption = "中继地址（留空并保存可停用中继）";
            Label relayLabel = AddLabel(surface, relayCaption, 16, 39, 435, 24);
            Color relayLabelColor = relayLabel.ForeColor;
            var relay = AddPathField(surface, "中继地址", 16, 65, 318);
            Button test = AddButton(surface, "测试连接", 346, 65, 105, 34, CopySoft, Muted);

            AddLabel(surface, "Codex 程序（留空自动检测）", 16, 102, 400, 25);
            var exe = AddPathField(surface, "Codex 程序路径", 16, 129, 338);
            Button browse = AddButton(surface, "浏览…", 366, 129, 85, 34, CopySoft, Muted);
            browse.Click += (sender, args) =>
            {
                using (var picker = new OpenFileDialog { Filter = "Codex 程序|codex.exe" })
                    if (picker.ShowDialog(config.FindForm()) == DialogResult.OK) exe.Text = picker.FileName;
            };
            AddLabel(surface, "本机显示名称", 16, 171, 108, 32);
            var computer = AddPathField(surface, "本机显示名称", 132, 170, 319);
            computer.MaxLength = 64;
            computer.Text = Environment.MachineName;

            AddLabel(surface, "Antigravity 网络", 16, 212, 128, 30);
            var agyMode = new ComboBox { AccessibleName = "Antigravity 网络", DropDownStyle = ComboBoxStyle.DropDownList,
                FlatStyle = FlatStyle.Flat, BackColor = Paper, ForeColor = Ink };
            agyMode.Items.AddRange(new[] { "跟随系统", "仅走代理（当前仅浏览）" });
            agyMode.SelectedIndex = 0;
            agyMode.SetBounds(151, 213, 300, 30);
            surface.Controls.Add(agyMode);
            Label networkNote = AddLabel(surface, systemNetwork, 16, 246, 435, 32);
            networkNote.ForeColor = Muted;
            agyMode.SelectedIndexChanged += (sender, args) =>
                networkNote.Text = agyMode.SelectedIndex == 1 ? proxyNetwork : systemNetwork;

            Button save = AddButton(surface, "保存设置", 331, 351, 120, 36, Accent, Color.White);
            Label note = AddLabel(surface, instructions, 16, 306, 435, 42);
            note.ForeColor = Muted;
            var startup = new CheckBox {
                Cursor = Cursors.Hand,
                Text = "登录 Windows 后自动启动 Codex Link（托盘）", AutoCheck = false,
                ForeColor = Ink, BackColor = Color.Transparent
            };
            startup.SetBounds(16, 276, 435, 30);
            surface.Controls.Add(startup);
            const string runPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
            const string approvalPath = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
            const string entry = "Codex Link";
            string command = "\"" + Path.Combine(Path.GetDirectoryName(runtime), "Codex Link.exe") + "\" --tray";
            Action readStartup = () => {
                using (var run = Registry.CurrentUser.OpenSubKey(runPath))
                using (var approval = Registry.CurrentUser.OpenSubKey(approvalPath))
                {
                    var flag = approval == null ? null : approval.GetValue(entry) as byte[];
                    startup.Checked = run != null && String.Equals(run.GetValue(entry) as string, command,
                        StringComparison.OrdinalIgnoreCase) && (flag == null || flag.Length == 0 || (flag[0] & 1) == 0);
                }
            };
            config.VisibleChanged += (sender, args) => {
                if (!config.Visible) return;
                try { readStartup(); startup.Enabled = true; }
                catch (Exception err) { startup.Enabled = false; note.ForeColor = Error; note.Text = err.Message; }
            };
            startup.Click += (sender, args) => {
                try
                {
                    using (var run = Registry.CurrentUser.CreateSubKey(runPath))
                    {
                        if (startup.Checked) run.DeleteValue(entry, false);
                        else
                        {
                            using (var approval = Registry.CurrentUser.OpenSubKey(approvalPath, true))
                                if (approval != null) approval.DeleteValue(entry, false);
                            run.SetValue(entry, command);
                        }
                    }
                    readStartup();
                    note.ForeColor = Online;
                    note.Text = startup.Checked ? "已开启。下次登录后，Codex Link 将在系统托盘运行。" : "已关闭 Codex Link 开机启动。";
                }
                catch (Exception err) { note.ForeColor = Error; note.Text = err.Message; }
            };
            var install = new LinkLabel { Text = "获取 Codex 桌面应用", LinkColor = Accent,
                TextAlign = ContentAlignment.MiddleLeft };
            install.SetBounds(16, 351, 162, 36);
            surface.Controls.Add(install);
            install.LinkClicked += (sender, args) =>
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("https://openai.com/codex/") { UseShellExecute = true });

            const string projectUrl = "https://github.com/sanker2008/Codex-Link";
            var project = new Button {
                Text = "By San", AccessibleName = "By San，打开 GitHub 项目",
                TextImageRelation = TextImageRelation.ImageBeforeText, ForeColor = Muted,
                FlatStyle = FlatStyle.Flat, Cursor = Cursors.Hand,
                UseVisualStyleBackColor = false, BackColor = surface.BackColor
            };
            project.FlatAppearance.BorderSize = 0;
            project.FlatAppearance.MouseOverBackColor = surface.BackColor;
            project.FlatAppearance.MouseDownBackColor = surface.BackColor;
            using (var stream = typeof(ControlPanel).Assembly.GetManifestResourceStream("GitHub.Mark.png"))
            using (var mark = Image.FromStream(stream))
            {
                var icon = new Bitmap(mark.Width + 6, mark.Height);
                using (var graphics = Graphics.FromImage(icon))
                    graphics.DrawImage(mark, new Rectangle(0, 0, mark.Width, mark.Height),
                        0, 0, mark.Width, mark.Height, GraphicsUnit.Pixel);
                project.Image = icon;
            }
            surface.Controls.Add(project);
            Font hoverFont = null;
            project.MouseEnter += (sender, args) => {
                if (hoverFont == null) hoverFont = new Font(project.Font, project.Font.Style | FontStyle.Underline);
                project.Font = hoverFont;
            };
            project.MouseLeave += (sender, args) => project.ResetFont();
            var projectTip = new ToolTip();
            projectTip.SetToolTip(project, "在 GitHub 上查看 Codex Link");
            project.Disposed += (sender, args) => {
                projectTip.Dispose();
                if (hoverFont != null) hoverFont.Dispose();
                project.Image.Dispose();
            };
            project.SetBounds(176, 350, 116, 38);
            project.Click += (sender, args) =>
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(projectUrl) { UseShellExecute = true });

            try
            {
                var settings = File.Exists(file) ? json.Deserialize<Settings>(ReadSharedFile(file)) : new Settings();
                if (!String.IsNullOrWhiteSpace(settings.computerName)) computer.Text = settings.computerName;
                exe.Text = settings.codexExe;
                agyMode.SelectedIndex = settings.agyNetworkMode == "proxy" ? 1 : 0;
                string origin = settings.relayOrigin;
                string distribution = Path.Combine(Path.GetDirectoryName(runtime), "distribution.json");
                if (!settings.relayDisabled && String.IsNullOrEmpty(origin) && File.Exists(distribution))
                    origin = json.Deserialize<Settings>(ReadSharedFile(distribution)).relayOrigin;
                relay.Text = settings.relayDisabled ? "" : origin;
            }
            catch
            {
                note.ForeColor = Error;
                note.Text = "无法读取连接设置。请检查后重新保存。";
            }

            test.Click += async (sender, args) =>
            {
                test.Enabled = save.Enabled = relay.Enabled = false;
                test.Text = "测试中…";
                test.ForeColor = Muted;
                relayLabel.ForeColor = relayLabelColor;
                relayLabel.Text = relayCaption;
                try
                {
                    await TestRelayConnection(ParseRelayAddress(relay.Text.Trim()));
                    test.ForeColor = Online;
                    test.Text = "中继可达";
                }
                catch (Exception err)
                {
                    test.ForeColor = Error;
                    test.Text = "测试失败";
                    relayLabel.ForeColor = Error;
                    relayLabel.Text = err is TaskCanceledException ? "测试超时，请检查网络和中继服务。" :
                        err is HttpRequestException ? "连接失败，请检查域名、HTTPS 证书和网络。" : err.Message;
                }
                finally { test.Enabled = save.Enabled = relay.Enabled = true; }
            };
            relay.TextChanged += (sender, args) => {
                test.Text = "测试连接";
                test.ForeColor = Muted;
                relayLabel.Text = relayCaption;
                relayLabel.ForeColor = relayLabelColor;
            };
            showComputerName(computer.Text.Trim());
            save.Click += (sender, args) =>
            {
                try
                {
                    string address = relay.Text.Trim(), path = exe.Text.Trim();
                    Uri uri = address.Length == 0 ? null : ParseRelayAddress(address);
                    bool proxyOnly = agyMode.SelectedIndex == 1;
                    if (path.Length > 0 && (!File.Exists(path) || !Path.GetFileName(path).Equals("codex.exe", StringComparison.OrdinalIgnoreCase)))
                        throw new ArgumentException("请选择有效的 codex.exe。");
                    Directory.CreateDirectory(runtime);
                    string temp = file + "." + Guid.NewGuid();
                    File.WriteAllText(temp, json.Serialize(new Settings {
                        relayDisabled = uri == null,
                        computerName = computer.Text.Trim() == Environment.MachineName ? "" : computer.Text.Trim(),
                        relayOrigin = uri == null ? "" : uri.GetLeftPart(UriPartial.Authority),
                        codexExe = path,
                        agyNetworkMode = proxyOnly ? "proxy" : "system",
                    }), new UTF8Encoding(false));
                    if (File.Exists(file)) File.Replace(temp, file, null);
                    else File.Move(temp, file);
                    computer.Text = String.IsNullOrWhiteSpace(computer.Text) ? Environment.MachineName : computer.Text.Trim();
                    showComputerName(computer.Text);
                    note.ForeColor = Online;
                    note.Text = "设置已保存。" + instructions;
                }
                catch (Exception err)
                {
                    note.ForeColor = Error;
                    note.Text = err.Message;
                }
            };
        }

        private async Task Update(string action, string name = null)
        {
            if (remote.IsDisposed || changingRemote) return;
            bool command = action != "/status";
            if (command)
            {
                changingRemote = true;
                ShowFeedback("正在处理…", Muted);
                await requests.WaitAsync();
            }
            else if (!requests.Wait(0)) return;

            try
            {
                if (remote.IsDisposed) return;
                string file = Path.Combine(runtime, "manager-" + Port + ".json");
                var record = json.Deserialize<Dictionary<string, string>>(ReadSharedFile(file));
                var url = new Uri(record["url"]);
                if (url.Scheme != "http" || url.Host != "127.0.0.1" || url.Fragment.Length != 65)
                    throw new InvalidOperationException();
                string reply = await Task.Run(() =>
                {
                    var request = (HttpWebRequest)WebRequest.Create(new Uri(url, action));
                    request.Proxy = null;
                    request.Timeout = 3500;
                    request.Headers["Authorization"] = "Bearer " + url.Fragment.Substring(1);
                    if (command)
                    {
                        request.Method = "POST";
                        request.Headers["Origin"] = url.GetLeftPart(UriPartial.Authority);
                        byte[] body = Encoding.UTF8.GetBytes(name ?? "");
                        request.ContentLength = body.Length;
                        if (body.Length > 0)
                            using (var stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
                    }
                    using (var response = request.GetResponse())
                    using (var reader = new StreamReader(response.GetResponseStream()))
                        return reader.ReadToEnd();
                });
                if (remote.IsDisposed) return;
                state = json.Deserialize<Snapshot>(reply);
                if (command)
                {
                    changingRemote = false;
                    string message = action.StartsWith("/approve/") ? "手机已配对，可以打开手机上的网页。" :
                        action.StartsWith("/revoke/") ? "已撤销所选手机的授权。" :
                        action.StartsWith("/rename/") ? "手机备注已保存。" : "";
                    ShowFeedback(message, Online);
                }
                if (!changingRemote) RenderRemote();
            }
            catch
            {
                if (remote.IsDisposed) return;
                if (command)
                {
                    changingRemote = false;
                    ShowFeedback("操作未完成，请重试。", Error);
                }
                else state = null;
                if (!changingRemote) RenderRemote();
            }
            finally
            {
                if (command) changingRemote = false;
                requests.Release();
            }
        }
    }
}
