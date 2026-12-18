using System.Drawing;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;

namespace AppPilot.Fixture;

internal static class Program
{
    private static readonly object Sync = new();
    private static bool cooperativeReserved;
    private static int operatorRejected;
    private static int unrelatedAppEvents;

    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        var args = Environment.GetCommandLineArgs();
        bool overlay = args.Contains("--overlay");
        bool cooperative = args.Contains("--cooperative") || args.Contains("--documents");
        bool sibling = args.Contains("--sibling");
        bool modalOnStart = args.Contains("--modal");
        string? controlPipe = args.FirstOrDefault(a => a.StartsWith("--control-pipe=", StringComparison.Ordinal))?["--control-pipe=".Length..];
        var form = new Form { Text = cooperative ? "AppPilot Cooperative Fixture" : "AppPilot Observation Fixture", Name = "AppPilotFixture", Width = overlay ? 300 : cooperative ? 760 : 640, Height = overlay ? 220 : cooperative ? 680 : 520, StartPosition = FormStartPosition.CenterScreen, BackColor = overlay ? Color.Red : Color.FromArgb(30, 80, 140), TopMost = overlay };
        var title = new Label { Name = "fixture-title", Text = overlay ? "Covering fixture overlay" : "Visible deterministic fixture surface", AutoSize = true, Font = new Font("Segoe UI", 18, FontStyle.Bold), ForeColor = Color.White, Location = new Point(30, 20) };
        var details = new Label { Name = "fixture-details", Text = "Blue background / gold marker", AutoSize = true, ForeColor = Color.Gold, Font = new Font("Segoe UI", 14), Location = new Point(30, 60) };
        form.Controls.Add(title);
        var input = new TextBox { Name = "fixture-input", AccessibleName = "Fixture input", Location = new Point(30, 110), Width = 260, TabIndex = 0 };
        var effects = new Label { Name = "fixture-effects", Text = "clicks=0;scrolls=0;drag=none", AutoSize = true, ForeColor = Color.White, Location = new Point(30, 150) };
        int clicks = 0, scrolls = 0;
        form.KeyPreview = true;
        form.KeyDown += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; e.SuppressKeyPress = true; return; } effects.Text = $"observed-keydown={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        form.KeyUp += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; return; } effects.Text = $"observed-keyup={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        var button = new Button { Name = "fixture-button", AccessibleName = "Fixture button", Text = "Click or drag", Location = new Point(30, 190), Width = 150, Height = 40, TabIndex = 1 };
        button.Click += (_, _) => { if (RejectOperatorInput()) return; clicks++; effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        Point? downAt = null;
        button.MouseDown += (_, e) => { if (RejectOperatorInput()) return; downAt = e.Location; effects.Text = $"observed-mousedown;clicks={clicks};scrolls={scrolls};drag=none"; };
        button.MouseMove += (_, e) => { if (downAt is { } p && Math.Abs(e.X - p.X) + Math.Abs(e.Y - p.Y) > 8) button.Tag = true; };
        button.MouseUp += (_, _) => { if (RejectOperatorInput()) return; string drag = Equals(button.Tag, true) ? "drag=done" : "drag=none"; button.Tag = false; effects.Text = $"observed-mouseup;clicks={clicks};scrolls={scrolls};{drag}"; downAt = null; };
        form.MouseWheel += (_, _) => { if (RejectOperatorInput()) return; scrolls++; effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        form.Controls.Add(input);
        form.Controls.Add(effects);
        form.Controls.Add(button);
        form.ActiveControl = input;
        if (!args.Contains("--no-sensitive"))
            form.Controls.Add(new TextBox { Name = "fixture-password", UseSystemPasswordChar = true, AccessibleName = "Fixture protected password", Location = new Point(30, 260), Width = 260, Text = "fixture-secret-not-for-capture" });
        form.Controls.Add(details);

        if (cooperative)
        {
            form.Height = 760;
            var selectedLabel = new Label { Name = "fixture-selected-document", Text = "selected=document-a", AutoSize = true, ForeColor = Color.White, Location = new Point(360, 20) };
            var status = new Label { Name = "fixture-status", Text = "clean;unsaved=false;reserved=false", AutoSize = true, ForeColor = Color.White, Location = new Point(360, 50) };
            var counters = new Label { Name = "fixture-counters", Text = "operator-rejected=0;unrelated-events=0", AutoSize = true, ForeColor = Color.White, Location = new Point(360, 80) };
            var tabs = new TabControl { Name = "fixture-documents", Location = new Point(30, 300), Width = 660, Height = 260 };
            var pageA = new TabPage("Document A") { Name = "fixture-tab-a" };
            var pageB = new TabPage("Document B") { Name = "fixture-tab-b" };
            var editorA = new TextBox { Name = "fixture-document-a", AccessibleName = "Document A editor", Multiline = true, Dock = DockStyle.Fill, ScrollBars = ScrollBars.Vertical };
            var editorB = new TextBox { Name = "fixture-document-b", AccessibleName = "Document B editor", Multiline = true, Dock = DockStyle.Fill, ScrollBars = ScrollBars.Vertical };
            var unsaved = new HashSet<string>();
            pageA.Controls.Add(editorA); pageB.Controls.Add(editorB); tabs.TabPages.Add(pageA); tabs.TabPages.Add(pageB); tabs.SelectedIndex = 0;
            void RefreshCoopStatus()
            {
                string selected = tabs.SelectedIndex == 0 ? "document-a" : "document-b";
                lock (Sync)
                {
                    selectedLabel.Text = $"selected={selected}";
                    status.Text = $"{(unsaved.Contains(selected) ? "modified" : "clean")};unsaved={unsaved.Contains(selected).ToString().ToLowerInvariant()};reserved={cooperativeReserved.ToString().ToLowerInvariant()}";
                    counters.Text = $"operator-rejected={operatorRejected};unrelated-events={Volatile.Read(ref unrelatedAppEvents)}";
                }
            }
            void OnEditorChanged(string name, TextBox editor)
            {
                if (RejectOperatorInput()) { return; }
                unsaved.Add(name);
                RefreshCoopStatus();
            }
            editorA.KeyDown += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; e.SuppressKeyPress = true; } };
            editorB.KeyDown += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; e.SuppressKeyPress = true; } };
            editorA.KeyPress += (_, e) => { if (RejectOperatorInput()) e.Handled = true; };
            editorB.KeyPress += (_, e) => { if (RejectOperatorInput()) e.Handled = true; };
            editorA.MouseDown += (_, e) => { if (RejectOperatorInput()) e = null!; };
            editorB.MouseDown += (_, e) => { if (RejectOperatorInput()) e = null!; };
            editorA.TextChanged += (_, _) => OnEditorChanged("document-a", editorA);
            editorB.TextChanged += (_, _) => OnEditorChanged("document-b", editorB);
            tabs.SelectedIndexChanged += (_, _) => RefreshCoopStatus();
            var modalButton = new Button { Name = "fixture-modal-button", AccessibleName = "Open modal", Text = "Open modal", Location = new Point(360, 110), Width = 140, Height = 32 };
            modalButton.Click += (_, _) => { if (RejectOperatorInput()) return; using var modal = new Form { Name = "fixture-modal", Text = "Fixture Modal", Width = 280, Height = 160, StartPosition = FormStartPosition.CenterParent }; modal.Controls.Add(new Label { Text = "Cooperative modal", AutoSize = true, Location = new Point(20, 20) }); modal.ShowDialog(form); };
            var viewingLabel = new Label { Name = "fixture-unrelated-surface", Text = "unrelated sibling surface", AutoSize = true, ForeColor = Color.White, Location = new Point(360, 160) };
            form.Controls.Add(selectedLabel); form.Controls.Add(status); form.Controls.Add(counters); form.Controls.Add(tabs); form.Controls.Add(modalButton); form.Controls.Add(viewingLabel);
            if (controlPipe is { Length: > 0 })
            {
                var thread = new Thread(() => RunControlPipe(controlPipe, form, tabs, editorA, editorB, unsaved, RefreshCoopStatus)) { IsBackground = true };
                thread.Start();
            }
            if (modalOnStart) form.Shown += (_, _) => { using var modal = new Form { Name = "fixture-modal", Text = "Fixture Modal", Width = 280, Height = 160, StartPosition = FormStartPosition.CenterParent }; modal.Controls.Add(new Label { Text = "Cooperative modal", AutoSize = true, Location = new Point(20, 20) }); modal.ShowDialog(form); };
            RefreshCoopStatus();
        }

        if (sibling)
        {
            var siblingForm = new Form { Text = "AppPilot Sibling Surface", Name = "AppPilotSibling", Width = 360, Height = 220, StartPosition = FormStartPosition.Manual, Location = new Point(form.Left + form.Width + 20, form.Top + 40), BackColor = Color.FromArgb(40, 120, 70) };
            var siblingInput = new TextBox { Name = "fixture-sibling-input", AccessibleName = "Sibling input", Location = new Point(20, 20), Width = 300 };
            var siblingEvents = new Label { Name = "fixture-sibling-events", Text = "unrelated-events=0", AutoSize = true, ForeColor = Color.White, Location = new Point(20, 60) };
            siblingInput.KeyDown += (_, _) => { int count = Interlocked.Increment(ref unrelatedAppEvents); siblingEvents.Text = $"unrelated-events={count}"; };
            siblingInput.TextChanged += (_, _) => { if (!cooperativeReserved) { int count = Interlocked.Increment(ref unrelatedAppEvents); siblingEvents.Text = $"unrelated-events={count}"; } };
            siblingForm.Controls.Add(siblingInput); siblingForm.Controls.Add(siblingEvents);
            siblingForm.Show(form);
        }

        Application.Run(form);
    }

    private static bool RejectOperatorInput()
    {
        lock (Sync)
        {
            if (!cooperativeReserved) return false;
            operatorRejected++;
            return true;
        }
    }

    private static void RunControlPipe(string pipeName, Form form, TabControl tabs, TextBox editorA, TextBox editorB, HashSet<string> unsaved, Action refresh)
    {
        for (;;)
        {
            try
            {
                using var server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                server.WaitForConnection();
                using var reader = new StreamReader(server, Encoding.UTF8, false, 1024, true);
                using var writer = new StreamWriter(server, new UTF8Encoding(false)) { AutoFlush = true };
                while (reader.ReadLine() is { } line)
                {
                    string command = line.Trim().ToUpperInvariant();
                    if (command == "RESERVE") { lock (Sync) cooperativeReserved = true; }
                    else if (command == "RELEASE") { lock (Sync) cooperativeReserved = false; }
                    else if (command == "STATUS" || command == "RESERVE" || command == "RELEASE") { }
                    else { writer.WriteLine(JsonSerializer.Serialize(new { ok = false, code = "UNKNOWN_CONTROL_COMMAND" })); continue; }
                    form.Invoke(refresh);
                    string selected = tabs.SelectedIndex == 0 ? "document-a" : "document-b";
                    bool reserved; int rejected, unrelated;
                    lock (Sync) { reserved = cooperativeReserved; rejected = operatorRejected; unrelated = Volatile.Read(ref unrelatedAppEvents); }
                    // The control channel never returns editor contents, a token or an expected result.
                    writer.WriteLine(JsonSerializer.Serialize(new
                    {
                        ok = true, reserved, selectedDocument = selected,
                        editors = new[] { new { name = editorA.Name, length = editorA.TextLength, modified = unsaved.Contains("document-a") }, new { name = editorB.Name, length = editorB.TextLength, modified = unsaved.Contains("document-b") } },
                        operatorInputRejected = rejected, unrelatedAppEvents = unrelated,
                        unsaved = unsaved.Contains(selected), open = !form.IsDisposed
                    }));
                }
            }
            catch { Thread.Sleep(100); }
        }
    }
}
