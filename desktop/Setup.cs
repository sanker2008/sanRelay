using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("sanRelay Setup")]
[assembly: AssemblyProduct("sanRelay")]

internal static class Setup {
    [STAThread]
    static int Main(string[] args) {
        bool quiet = Array.IndexOf(args, "/quiet") >= 0;
        string root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string target = Path.Combine(root, "Programs", "Codex Link");
        string staging = target + ".install-" + Guid.NewGuid().ToString("N");
        string backup = staging + ".previous";
        try {
            Directory.CreateDirectory(staging);
            using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            using (var zip = new ZipArchive(payload, ZipArchiveMode.Read)) {
                foreach (var entry in zip.Entries) {
                    string path = Path.GetFullPath(Path.Combine(staging, entry.FullName));
                    if (!path.StartsWith(staging + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("安装包路径无效");
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    if (entry.Name.Length > 0) entry.ExtractToFile(path);
                }
            }
            var installed = new List<string>();
            var replaced = new List<string>();
            try {
                foreach (var source in Directory.GetFiles(staging, "*", SearchOption.AllDirectories)) {
                    string relative = source.Substring(staging.Length + 1);
                    string dest = Path.Combine(target, relative);
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    if (File.Exists(dest)) {
                        string previous = Path.Combine(backup, relative);
                        Directory.CreateDirectory(Path.GetDirectoryName(previous));
                        File.Move(dest, previous);
                        replaced.Add(relative);
                    }
                    File.Move(source, dest);
                    installed.Add(dest);
                }
            } catch {
                foreach (var file in installed) File.Delete(file);
                foreach (var relative in replaced) File.Move(Path.Combine(backup, relative), Path.Combine(target, relative));
                throw;
            }
            if (Directory.Exists(backup)) {
                try { Directory.Delete(backup, true); } catch { }
            }
            string app = Path.Combine(target, "Codex Link.exe");
            var programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string legacyShortcut = Path.Combine(programs, "Codex Link.lnk");
            if (File.Exists(legacyShortcut)) File.Delete(legacyShortcut);
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic shortcut = shell.CreateShortcut(Path.Combine(programs, "sanRelay.lnk"));
            shortcut.TargetPath = app; shortcut.WorkingDirectory = target; shortcut.Save();
            if (!quiet) Process.Start(app);
            return 0;
        } catch (Exception ex) {
            if (!quiet) MessageBox.Show("请关闭已安装的 sanRelay 及其服务后再试。\n" + ex.Message, "安装失败");
            return 1;
        } finally { if (Directory.Exists(staging)) Directory.Delete(staging,true); }
    }
}
