using System.Drawing;
using System.Windows.Forms;

namespace AppPilot.Fixture;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        bool overlay = Environment.GetCommandLineArgs().Contains("--overlay");
        var form = new Form { Text = "AppPilot Observation Fixture", Name = "AppPilotFixture", Width = overlay ? 300 : 640, Height = overlay ? 220 : 520, StartPosition = FormStartPosition.CenterScreen, BackColor = overlay ? Color.Red : Color.FromArgb(30, 80, 140), TopMost = overlay };
        var title = new Label { Name = "fixture-title", Text = overlay ? "Covering fixture overlay" : "Visible deterministic fixture surface", AutoSize = true, Font = new Font("Segoe UI", 18, FontStyle.Bold), ForeColor = Color.White, Location = new Point(30, 20) };
        var details = new Label { Name = "fixture-details", Text = "Blue background / gold marker", AutoSize = true, ForeColor = Color.Gold, Font = new Font("Segoe UI", 14), Location = new Point(30, 60) };
        form.Controls.Add(title);
        // Every interactive surface is disjoint and uniquely identifiable so a click can
        // never be intercepted by an overlapping label or land in the password field.
        var input = new TextBox { Name = "fixture-input", AccessibleName = "Fixture input", Location = new Point(30, 110), Width = 260, TabIndex = 0 };
        // No AccessibleName: a Label's UIA Name must track its Text so the native harness can
        // observe the actual effect instead of a constant accessible label.
        var effects = new Label { Name = "fixture-effects", Text = "clicks=0;scrolls=0;drag=none", AutoSize = true, ForeColor = Color.White, Location = new Point(30, 150) };
        int clicks = 0, scrolls = 0;
        form.KeyPreview = true;
        form.KeyDown += (_, e) => { effects.Text = $"observed-keydown={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        form.KeyUp += (_, e) => { effects.Text = $"observed-keyup={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        var button = new Button { Name = "fixture-button", AccessibleName = "Fixture button", Text = "Click or drag", Location = new Point(30, 190), Width = 150, Height = 40, TabIndex = 1 };
        button.Click += (_, _) => { clicks++; effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        Point? downAt = null;
        button.MouseDown += (_, e) => { downAt = e.Location; effects.Text = $"observed-mousedown;clicks={clicks};scrolls={scrolls};drag=none"; };
        button.MouseMove += (_, e) => { if (downAt is { } p && Math.Abs(e.X - p.X) + Math.Abs(e.Y - p.Y) > 8) button.Tag = true; };
        button.MouseUp += (_, _) => { string drag = Equals(button.Tag, true) ? "drag=done" : "drag=none"; button.Tag = false; effects.Text = $"observed-mouseup;clicks={clicks};scrolls={scrolls};{drag}"; downAt = null; };
        form.MouseWheel += (_, _) => { scrolls++; effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        form.Controls.Add(input);
        form.Controls.Add(effects);
        form.Controls.Add(button);
        form.ActiveControl = input;
        if (!Environment.GetCommandLineArgs().Contains("--no-sensitive"))
            form.Controls.Add(new TextBox { Name = "fixture-password", UseSystemPasswordChar = true, AccessibleName = "Fixture protected password", Location = new Point(30, 260), Width = 260, Text = "fixture-secret-not-for-capture" });
        form.Controls.Add(details);
        Application.Run(form);
    }
}
