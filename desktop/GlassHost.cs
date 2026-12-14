using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed partial class ControlPanel
{
    private Process glass;
    private bool glassReady;
    private DateTime glassStartupDeadline;
    private string lastGlassState;
    private Image lastGlassImage;
    private string glassQr = "";
    private RadioButton[] navigation;
    private string GlassExecutable { get { return Path.Combine(project, "glass", "CodexLink.Glass.exe"); } }

    private bool OpenGlass()
    {
        if (glass != null)
        {
            if (glass.HasExited) return false;
            if (glassReady)
            {
                WriteGlass("activate");
                Hide();
            }
            return true;
        }
        string executable = GlassExecutable;
        if (!File.Exists(executable)) return false;
        var child = new Process {
            StartInfo = new ProcessStartInfo(executable) {
                WorkingDirectory = Path.GetDirectoryName(executable), UseShellExecute = false,
                RedirectStandardInput = true, RedirectStandardOutput = true, CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
            }, EnableRaisingEvents = true,
        };
        child.OutputDataReceived += (sender, args) => {
            if (args.Data != null) OnGlassEvent(child, () => GlassCommand(args.Data));
        };
        child.Exited += (sender, args) => OnGlassEvent(child, () => {
            bool failed = !glassReady || child.ExitCode != 0;
            glass = null;
            glassReady = false;
            child.Dispose();
            if (failed && navigation[0].Checked) ShowLegacyPanel();
            else if (!Visible) timer.Stop();
        });
        try
        {
            glass = child;
            lastGlassState = null;
            glassReady = false;
            glassStartupDeadline = DateTime.UtcNow.AddSeconds(12);
            child.Start();
            child.BeginOutputReadLine();
            return true;
        }
        catch (System.ComponentModel.Win32Exception) { glass = null; child.Dispose(); return false; }
    }

    private void OnGlassEvent(Process child, Action action)
    {
        try
        {
            if (!IsDisposed && IsHandleCreated)
                BeginInvoke((Action)(() => { if (child == glass) action(); }));
        }
        catch (InvalidOperationException) { }
    }

    private void CloseGlass()
    {
        Process child = glass;
        glass = null;
        glassReady = false;
        if (child == null) return;
        using (child)
        {
            try { if (!child.HasExited) child.Kill(); }
            catch (System.ComponentModel.Win32Exception) { }
            catch (InvalidOperationException) { }
        }
    }

    private void WriteGlass(string line)
    {
        try
        {
            if (glass == null || glass.HasExited) return;
            // Framework console encoding varies by Windows language; the wire is always UTF-8.
            byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
            glass.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
            glass.StandardInput.BaseStream.Flush();
        }
        catch (IOException) { }
        catch (InvalidOperationException) { }
    }

    private void GlassCommand(string command)
    {
        if (command == "ready")
        {
            glassReady = true;
            Hide();
            RefreshStatus();
            timer.Start();
            return;
        }
        if (!glassReady) return;
        if (command == "Tail" || command == "Remote" || command == "Settings")
        {
            WriteGlass("hide");
            navigation[command == "Remote" ? 1 : command == "Tail" ? 2 : 3].Checked = true;
            ShowLegacyPanel();
            return;
        }
        int index;
        if (command.StartsWith("adapter:") && int.TryParse(command.Substring(8), out index))
        {
            if (!serviceEnabled && action == null && index >= 0 && index < adapters.Items.Count)
                adapters.SelectedIndex = index;
        }
        else switch (command)
        {
            case "Refresh": if (refreshPin.Enabled) RefreshPairingCode(); break;
            case "Toggle": if (toggle.Enabled) ToggleService(); break;
            case "Copy": if (copy.Enabled) CopyAddress(); break;
            case "Address": if (address.Enabled) OpenAddress(); break;
            case "Restart": if (restartCodex.Enabled) OpenSharedDesktop(true); break;
            case "Launch": if (launchDesktop.Enabled) OpenSharedDesktop(); break;
        }
        SendGlassState();
    }

    private void SendGlassState()
    {
        if (!glassReady || glass == null) return;
        if (!ReferenceEquals(lastGlassImage, qr.Image))
        {
            lastGlassImage = qr.Image;
            glassQr = "";
            if (qr.Image != null)
                using (var buffer = new MemoryStream())
                {
                    qr.Image.Save(buffer, ImageFormat.Png);
                    glassQr = Convert.ToBase64String(buffer.ToArray());
                }
        }
        string json = new JavaScriptSerializer().Serialize(new {
            Service = status.Text, Presence = connection.Text, Shared = desktopStatus.Text, Hint = hint.Text,
            ComputerName = computerName.Text,
            Pin = pin.Text, Qr = glassQr, QrHint = qr.Image == null ? placeholder.Text : "",
            RefreshEnabled = refreshPin.Enabled, ToggleEnabled = toggle.Enabled,
            CopyEnabled = copy.Enabled, AddressEnabled = address.Enabled, RestartEnabled = restartCodex.Enabled,
            LaunchEnabled = launchDesktop.Enabled, Toggle = toggle.Text, Copy = copy.Text, Address = address.Text,
            Adapters = adapters.Items.Cast<object>().Select(a => a.ToString()).ToArray(),
            Selected = adapters.SelectedIndex, Editable = !serviceEnabled, AdapterEnabled = adapters.Enabled,
            ActiveAdapter = activeAdapter.Text,
        });
        if (json == lastGlassState) return;
        WriteGlass(json);
        lastGlassState = json;
    }
}
