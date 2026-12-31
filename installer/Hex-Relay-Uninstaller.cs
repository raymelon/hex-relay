using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

public class UninstallForm : Form
{
    private readonly string repoRoot;
    private readonly Label statusLabel = new Label();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Button uninstallBtn = new Button();
    private readonly Button cancelBtn = new Button();
    private bool running;

    private static readonly Color Dark = Color.FromArgb(13, 23, 40);
    private static readonly Color PanelColor = Color.FromArgb(23, 38, 59);
    private static readonly Color Mint = Color.FromArgb(86, 217, 162);
    private static readonly Color Ink = Color.FromArgb(7, 26, 20);
    private static readonly Color Soft = Color.FromArgb(183, 201, 220);
    private static readonly Color Danger = Color.FromArgb(255, 155, 155);

    public UninstallForm()
    {
        repoRoot = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
        Text = "Hex Relay Uninstall";
        ClientSize = new Size(660, 446);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        BackColor = Dark;
        ForeColor = Color.White;
        Font = new Font("Segoe UI", 10f);
        AutoScaleMode = AutoScaleMode.Dpi;

        Label title = new Label();
        title.Text = "Uninstall Hex Relay";
        title.Location = new Point(34, 24);
        title.AutoSize = true;
        title.Font = new Font("Segoe UI", 22f, FontStyle.Bold);
        title.ForeColor = Mint;

        Label intro = new Label();
        intro.Text = "Remove Hex Relay from this host PC.";
        intro.Location = new Point(38, 78);
        intro.Size = new Size(584, 26);
        intro.Font = new Font("Segoe UI", 11f);
        intro.ForeColor = Soft;

        Panel card = new Panel();
        card.Location = new Point(34, 118);
        card.Size = new Size(592, 190);
        card.BackColor = PanelColor;

        Label removesTitle = new Label();
        removesTitle.Text = "Removed from this host";
        removesTitle.Location = new Point(22, 18);
        removesTitle.AutoSize = true;
        removesTitle.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
        removesTitle.ForeColor = Mint;

        Label removes = new Label();
        removes.Text = "- Tray app and relay process\r\n- Certificate, private key, config and paired-device records\r\n- Runtime binaries, backups, autostart entry\r\n- Installer-owned firewall rule, if any\r\n- Hex Relay desktop shortcut, if present";
        removes.Location = new Point(24, 46);
        removes.Size = new Size(548, 108);
        removes.ForeColor = Color.White;

        Label keeps = new Label();
        keeps.Text = "Kept: .runtime\\logs (plus the app source and installer files).\r\nPaired client PCs are not modified remotely. Their old keys stop working; remove their old certificates on those PCs.";
        keeps.Location = new Point(22, 154);
        keeps.Size = new Size(552, 42);
        keeps.ForeColor = Soft;
        keeps.Font = new Font("Segoe UI", 8.5f);
        card.Controls.AddRange(new Control[] { removesTitle, removes, keeps });

        statusLabel.Location = new Point(36, 326);
        statusLabel.Size = new Size(592, 40);
        statusLabel.ForeColor = Soft;
        statusLabel.Text = "Ready to uninstall.";
        statusLabel.Font = new Font("Segoe UI", 10f);

        progress.Location = new Point(36, 369);
        progress.Size = new Size(590, 14);
        progress.Style = ProgressBarStyle.Marquee;
        progress.Visible = false;

        StyleButton(uninstallBtn, "Uninstall", Color.FromArgb(150, 65, 78), Color.White, new Point(36, 390), new Size(170, 38));
        StyleButton(cancelBtn, "Cancel", Color.FromArgb(36, 66, 95), Color.White, new Point(524, 390), new Size(104, 38));

        uninstallBtn.Click += UninstallClick;
        cancelBtn.Click += delegate { if (!running) Close(); };
        FormClosing += delegate(object sender, FormClosingEventArgs e) { if (running) e.Cancel = true; };
        AcceptButton = cancelBtn;
        Controls.AddRange(new Control[] { title, intro, card, statusLabel, progress, uninstallBtn, cancelBtn });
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

    private void AppendStatus(string line)
    {
        if (IsDisposed || !IsHandleCreated) return;
        string clean = (line ?? "").Trim();
        if (clean.Length == 0) return;
        if (clean.Length > 150) clean = clean.Substring(0, 140) + "...";
        BeginInvoke(new Action(delegate { statusLabel.Text = clean; }));
    }

    private void UninstallClick(object sender, EventArgs e)
    {
        if (running) return;
        DialogResult confirm = MessageBox.Show(this, "Uninstall Hex Relay from this host PC?\r\n\r\nThis stops the tray and relay, then removes the host runtime, pairing records, certificate, autostart entry and desktop shortcut. Logs are kept.", "Hex Relay Uninstall", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
        if (confirm != DialogResult.Yes) return;
        string script = Path.Combine(repoRoot, "scripts", "uninstall.ps1");
        if (!File.Exists(script))
        {
            MessageBox.Show(this, "Uninstaller script is missing: " + script, "Hex Relay Uninstall", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        ProcessStartInfo info = new ProcessStartInfo("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"");
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.WorkingDirectory = repoRoot;

        running = true;
        statusLabel.ForeColor = Soft;
        statusLabel.Text = "Uninstalling Hex Relay...";
        progress.Visible = true;
        uninstallBtn.Enabled = false;
        cancelBtn.Enabled = false;

        Process process = new Process();
        process.StartInfo = info;
        process.OutputDataReceived += delegate(object s, DataReceivedEventArgs args) { AppendStatus(args.Data); };
        process.ErrorDataReceived += delegate(object s, DataReceivedEventArgs args) { AppendStatus(args.Data); };
        process.Exited += delegate
        {
            int code = -1;
            try { process.WaitForExit(); code = process.ExitCode; } catch { }
            try { BeginInvoke(new Action(delegate { Finished(code); })); } catch { }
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
            running = false;
            progress.Visible = false;
            uninstallBtn.Enabled = true;
            cancelBtn.Enabled = true;
            statusLabel.ForeColor = Danger;
            statusLabel.Text = "Could not start uninstaller: " + error.Message;
        }
    }

    private void Finished(int exitCode)
    {
        running = false;
        progress.Visible = false;
        cancelBtn.Enabled = true;
        if (exitCode == 0)
        {
            statusLabel.ForeColor = Mint;
            statusLabel.Text = "Uninstall complete. Hex Relay was removed from this host PC. Logs were kept.";
            uninstallBtn.Visible = false;
            cancelBtn.Text = "Close";
            AcceptButton = cancelBtn;
            cancelBtn.Focus();
        }
        else
        {
            statusLabel.ForeColor = Danger;
            statusLabel.Text = "Uninstall failed (exit code " + exitCode + "). Nothing further was removed; read the status/logs and retry.";
            uninstallBtn.Enabled = true;
            uninstallBtn.Text = "Retry";
        }
    }

    [STAThread]
    public static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new UninstallForm());
    }
}
