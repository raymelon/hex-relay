using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Windows.Forms;

public class SetupForm : Form
{
    private readonly string repoRoot;
    private readonly TextBox hostBox = new TextBox();
    private readonly TextBox portBox = new TextBox();
    private readonly TextBox discoveryBox = new TextBox();
    private readonly CheckBox shortcutBox = new CheckBox();
    private readonly Label statusLabel = new Label();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Button installBtn = new Button();
    private readonly Button cancelBtn = new Button();
    private readonly Button finishBtn = new Button();
    private readonly Button pairBtn = new Button();
    private bool installing;

    private static readonly Color Dark = Color.FromArgb(13, 23, 40);
    private static readonly Color PanelColor = Color.FromArgb(23, 38, 59);
    private static readonly Color Mint = Color.FromArgb(86, 217, 162);
    private static readonly Color Ink = Color.FromArgb(7, 26, 20);
    private static readonly Color Soft = Color.FromArgb(183, 201, 220);
    private static readonly Color Gold = Color.FromArgb(255, 210, 125);

    public SetupForm()
    {
        repoRoot = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
        Text = "Hex Relay Setup";
        ClientSize = new Size(720, 560);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        BackColor = Dark;
        ForeColor = Color.White;
        Font = new Font("Segoe UI", 10f);
        AutoScaleMode = AutoScaleMode.Dpi;

        Label title = new Label();
        title.Text = "Hex Relay Setup";
        title.Location = new Point(34, 24);
        title.AutoSize = true;
        title.Font = new Font("Segoe UI", 23f, FontStyle.Bold);
        title.ForeColor = Mint;

        Label subtitle = new Label();
        subtitle.Text = "Install the host relay, tray app, and pairing tools on this Windows PC.";
        subtitle.Location = new Point(38, 76);
        subtitle.Size = new Size(640, 26);
        subtitle.Font = new Font("Segoe UI", 11f);
        subtitle.ForeColor = Soft;

        Panel card = new Panel();
        card.Location = new Point(34, 116);
        card.Size = new Size(652, 286);
        card.BackColor = PanelColor;

        Label hostLabel = FieldLabel("Host address on this local network", 24, 20);
        hostBox.Location = new Point(26, 46);
        hostBox.Size = new Size(300, 30);
        hostBox.Font = new Font("Segoe UI", 11f);
        hostBox.BackColor = Color.FromArgb(7, 20, 34);
        hostBox.ForeColor = Color.White;
        hostBox.BorderStyle = BorderStyle.FixedSingle;
        hostBox.Text = DetectLanIp();

        Label portLabel = FieldLabel("Port", 352, 20);
        portBox.Location = new Point(354, 46);
        portBox.Size = new Size(120, 30);
        portBox.Font = new Font("Segoe UI", 11f);
        portBox.BackColor = Color.FromArgb(7, 20, 34);
        portBox.ForeColor = Color.White;
        portBox.BorderStyle = BorderStyle.FixedSingle;
        portBox.Text = "7443";

        Label discoveryLabel = FieldLabel("Hex discovery file", 24, 96);
        discoveryBox.Location = new Point(26, 122);
        discoveryBox.Size = new Size(506, 30);
        discoveryBox.Font = new Font("Segoe UI", 10f);
        discoveryBox.BackColor = Color.FromArgb(7, 20, 34);
        discoveryBox.ForeColor = Color.White;
        discoveryBox.BorderStyle = BorderStyle.FixedSingle;
        discoveryBox.Text = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "hex", "local-api.json");

        Button browseBtn = new Button();
        browseBtn.Text = "Browse...";
        browseBtn.Location = new Point(542, 121);
        browseBtn.Size = new Size(86, 32);
        browseBtn.FlatStyle = FlatStyle.Flat;
        browseBtn.BackColor = Color.FromArgb(36, 66, 95);
        browseBtn.ForeColor = Color.White;
        browseBtn.Click += delegate
        {
            using (OpenFileDialog dialog = new OpenFileDialog())
            {
                dialog.Title = "Select Hex discovery file";
                dialog.Filter = "JSON files (*.json)|*.json|All files (*.*)|*.*";
                dialog.CheckFileExists = false;
                string directory = Path.GetDirectoryName(discoveryBox.Text.Trim());
                if (!string.IsNullOrEmpty(directory) && Directory.Exists(directory)) dialog.InitialDirectory = directory;
                if (dialog.ShowDialog(this) == DialogResult.OK) discoveryBox.Text = dialog.FileName;
            }
        };

        shortcutBox.Text = "Create a desktop shortcut";
        shortcutBox.Location = new Point(26, 184);
        shortcutBox.AutoSize = true;
        shortcutBox.Checked = true;
        shortcutBox.ForeColor = Color.White;
        shortcutBox.Font = new Font("Segoe UI", 10.5f);

        Label note = new Label();
        note.Text = "Installs for the current Windows user. Node.js must already be installed.\r\nReinstalling keeps existing pairing data and restarts the relay.";
        note.Location = new Point(26, 222);
        note.Size = new Size(600, 48);
        note.ForeColor = Soft;
        note.Font = new Font("Segoe UI", 9.5f);

        card.Controls.AddRange(new Control[] { hostLabel, hostBox, portLabel, portBox, discoveryLabel, discoveryBox, browseBtn, shortcutBox, note });

        statusLabel.Location = new Point(36, 418);
        statusLabel.Size = new Size(650, 46);
        statusLabel.ForeColor = Soft;
        statusLabel.Font = new Font("Segoe UI", 10f);
        statusLabel.Text = "Ready to install.";

        progress.Location = new Point(36, 470);
        progress.Size = new Size(648, 16);
        progress.Style = ProgressBarStyle.Marquee;
        progress.Visible = false;

        StyleButton(installBtn, "Install", Mint, Ink, new Point(36, 496), new Size(174, 42));
        StyleButton(cancelBtn, "Cancel", Color.FromArgb(36, 66, 95), Color.White, new Point(558, 496), new Size(126, 42));
        StyleButton(finishBtn, "Finish", Mint, Ink, new Point(558, 496), new Size(126, 42));
        finishBtn.Visible = false;
        StyleButton(pairBtn, "Pair a device", Color.FromArgb(36, 66, 95), Color.White, new Point(356, 496), new Size(190, 42));
        pairBtn.Visible = false;
        pairBtn.Click += delegate { LaunchPairing(); };

        installBtn.Click += InstallBtnClick;
        cancelBtn.Click += delegate { if (!installing) Close(); };
        finishBtn.Click += delegate { Close(); };
        FormClosing += delegate(object sender, FormClosingEventArgs e) { if (installing) e.Cancel = true; };
        AcceptButton = installBtn;

        Controls.AddRange(new Control[] { title, subtitle, card, statusLabel, progress, installBtn, cancelBtn, finishBtn, pairBtn });
    }

    private Label FieldLabel(string text, int x, int y)
    {
        Label label = new Label();
        label.Text = text;
        label.Location = new Point(x, y);
        label.AutoSize = true;
        label.ForeColor = Color.White;
        label.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
        return label;
    }

    private void StyleButton(Button button, string text, Color back, Color fore, Point location, Size size)
    {
        button.Text = text;
        button.Location = location;
        button.Size = size;
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        button.BackColor = back;
        button.ForeColor = fore;
        button.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
        button.UseVisualStyleBackColor = false;
    }

    private static string DetectLanIp()
    {
        string fallback = "";
        try
        {
            foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                IPInterfaceProperties properties = nic.GetIPProperties();
                bool hasIpv4Gateway = false;
                foreach (GatewayIPAddressInformation gateway in properties.GatewayAddresses)
                {
                    if (gateway.Address.AddressFamily == AddressFamily.InterNetwork && !gateway.Address.Equals(IPAddress.Any)) hasIpv4Gateway = true;
                }
                foreach (UnicastIPAddressInformation address in properties.UnicastAddresses)
                {
                    if (address.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                    string value = address.Address.ToString();
                    if (value.StartsWith("169.254.")) continue;
                    if (hasIpv4Gateway) return value;
                    if (fallback.Length == 0) fallback = value;
                }
            }
        }
        catch { }
        return fallback;
    }

    private void AppendStatus(string line)
    {
        if (IsDisposed || !IsHandleCreated) return;
        string clean = (line ?? "").Trim();
        if (clean.Length == 0) return;
        if (clean.Length > 150) clean = clean.Substring(0, 150) + "...";
        BeginInvoke(new Action(delegate { statusLabel.Text = clean; }));
    }

    private void InstallBtnClick(object sender, EventArgs e)
    {
        if (installing) return;
        string host = hostBox.Text.Trim();
        IPAddress parsed;
        if (!IPAddress.TryParse(host, out parsed)) { MessageBox.Show(this, "Enter a valid local IPv4 address.", "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning); return; }
        int port;
        if (!int.TryParse(portBox.Text.Trim(), out port) || port < 1 || port > 65535) { MessageBox.Show(this, "Port must be between 1 and 65535.", "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning); return; }
        string discovery = discoveryBox.Text.Trim();
        if (discovery.Length == 0) { MessageBox.Show(this, "Select the Hex discovery file.", "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning); return; }
        string installScript = Path.Combine(repoRoot, "scripts", "install.ps1");
        if (!File.Exists(installScript)) { MessageBox.Show(this, "Installer files are missing. Keep Hex-Relay-Setup.exe in the hex-relay folder.\r\nMissing: " + installScript, "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Error); return; }
        string runtimeConfig = Path.Combine(repoRoot, ".runtime", "config.json");
        if (File.Exists(runtimeConfig))
        {
            DialogResult existing = MessageBox.Show(this, "Hex Relay runtime data already exists.\r\n\r\nReinstalling keeps existing pairing data and restarts the relay. Continue?", "Hex Relay Setup", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (existing != DialogResult.Yes) return;
        }

        string arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + installScript + "\" -ListenHost \"" + host + "\" -ListenPort " + port + " -HexDiscoveryFile \"" + discovery + "\"";
        if (shortcutBox.Checked) arguments += " -DesktopShortcut";
        ProcessStartInfo info = new ProcessStartInfo("powershell.exe", arguments);
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.WorkingDirectory = repoRoot;

        installing = true;
        statusLabel.ForeColor = Soft;
        statusLabel.Text = "Installing Hex Relay...";
        progress.Visible = true;
        installBtn.Enabled = false;
        cancelBtn.Enabled = false;
        foreach (Control control in new Control[] { hostBox, portBox, discoveryBox, shortcutBox }) control.Enabled = false;

        Process process = new Process();
        process.StartInfo = info;
        process.OutputDataReceived += delegate(object s, DataReceivedEventArgs args) { AppendStatus(args.Data); };
        process.ErrorDataReceived += delegate(object s, DataReceivedEventArgs args) { AppendStatus(args.Data); };
        process.Exited += delegate
        {
            int code = -1;
            try { process.WaitForExit(); code = process.ExitCode; } catch { }
            try { BeginInvoke(new Action(delegate { InstallFinished(code); })); } catch { }
        };
        try
        {
            process.EnableRaisingEvents = true;
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
        }
        catch (Exception error)
        {
            installing = false;
            progress.Visible = false;
            installBtn.Enabled = true;
            cancelBtn.Enabled = true;
            statusLabel.ForeColor = Color.FromArgb(255, 155, 155);
            statusLabel.Text = "Could not start installer: " + error.Message;
        }
    }

    private void InstallFinished(int exitCode)
    {
        installing = false;
        progress.Visible = false;
        if (exitCode == 0)
        {
            statusLabel.ForeColor = Mint;
            statusLabel.Text = "Hex Relay is installed and running. Pair a device from the Hex Relay tray icon.";
            installBtn.Visible = false;
            cancelBtn.Visible = false;
            pairBtn.Visible = true;
            finishBtn.Visible = true;
            finishBtn.Focus();
            AcceptButton = finishBtn;
        }
        else
        {
            statusLabel.ForeColor = Color.FromArgb(255, 155, 155);
            statusLabel.Text = "Installation failed (exit code " + exitCode + "). Fix the issue above, then retry.";
            installBtn.Enabled = true;
            installBtn.Text = "Retry";
            cancelBtn.Enabled = true;
            cancelBtn.Text = "Close";
            foreach (Control control in new Control[] { hostBox, portBox, discoveryBox, shortcutBox }) control.Enabled = true;
        }
    }

    private void LaunchPairing()
    {
        string script = Path.Combine(repoRoot, "scripts", "pair-device.ps1");
        if (!File.Exists(script))
        {
            MessageBox.Show(this, "Pairing helper is missing: " + script, "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        try
        {
            ProcessStartInfo info = new ProcessStartInfo("powershell.exe", "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + script + "\"");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WorkingDirectory = repoRoot;
            Process.Start(info);
        }
        catch (Exception error)
        {
            MessageBox.Show(this, "Could not open Pair a device: " + error.Message, "Hex Relay Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    [STAThread]
    public static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm());
    }
}
