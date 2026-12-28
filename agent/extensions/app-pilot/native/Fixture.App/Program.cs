using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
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
        // Opt-in fixture-only protected-content simulation via WDA_EXCLUDEFROMCAPTURE.
        // Real elevation/UIPI cannot be simulated safely in-process; that remains a live-only test.
        bool simulateProtected = args.Contains("--simulate-protected") || args.Contains("--protected");
        string? controlPipe = args.FirstOrDefault(a => a.StartsWith("--control-pipe=", StringComparison.Ordinal))?["--control-pipe=".Length..];
        var form = new Form { Text = cooperative ? "AppPilot Cooperative Fixture" : "AppPilot Observation Fixture", Name = "AppPilotFixture", Width = overlay ? 300 : cooperative ? 760 : 640, Height = overlay ? 220 : cooperative ? 680 : 520, StartPosition = FormStartPosition.CenterScreen, BackColor = overlay ? Color.Red : Color.FromArgb(30, 80, 140), TopMost = overlay };
        var title = new Label { Name = "fixture-title", Text = overlay ? "Covering fixture overlay" : "Visible deterministic fixture surface", AutoSize = true, Font = new Font("Segoe UI", 18, FontStyle.Bold), ForeColor = Color.White, Location = new Point(30, 20) };
        var details = new Label { Name = "fixture-details", Text = "Blue background / gold marker", AutoSize = true, ForeColor = Color.Gold, Font = new Font("Segoe UI", 14), Location = new Point(30, 60) };
        form.Controls.Add(title);
        var input = new TextBox { Name = "fixture-input", AccessibleName = "Fixture input", Location = new Point(30, 110), Width = 260, TabIndex = 0 };
        var effects = new Label { Name = "fixture-effects", Text = "clicks=0;scrolls=0;drag=none", AutoSize = true, ForeColor = Color.White, Location = new Point(30, 150) };
        int clicks = 0, scrolls = 0;
        FixtureControlState? state = null;
        form.KeyPreview = true;
        form.KeyDown += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; e.SuppressKeyPress = true; return; } if (state is { } keyState) Interlocked.Increment(ref keyState.KeyDownCount); effects.Text = $"observed-keydown={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        form.KeyUp += (_, e) => { if (RejectOperatorInput()) { e.Handled = true; return; } effects.Text = $"observed-keyup={e.KeyCode};clicks={clicks};scrolls={scrolls};drag=none"; };
        var button = new Button { Name = "fixture-button", AccessibleName = "Fixture button", Text = "Click or drag", Location = new Point(30, 190), Width = 150, Height = 40, TabIndex = 1 };
        button.Click += (_, _) => { if (RejectOperatorInput()) return; clicks++; if (state is { } clickState) Interlocked.Increment(ref clickState.ButtonClickCount); effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        Point? downAt = null;
        button.MouseDown += (_, e) => { if (RejectOperatorInput()) return; downAt = e.Location; effects.Text = $"observed-mousedown;clicks={clicks};scrolls={scrolls};drag=none"; };
        button.MouseMove += (_, e) => { if (downAt is { } p && Math.Abs(e.X - p.X) + Math.Abs(e.Y - p.Y) > 8) button.Tag = true; };
        button.MouseUp += (_, _) => { if (RejectOperatorInput()) return; string drag = Equals(button.Tag, true) ? "drag=done" : "drag=none"; button.Tag = false; effects.Text = $"observed-mouseup;clicks={clicks};scrolls={scrolls};{drag}"; downAt = null; };
        form.MouseWheel += (_, _) => { if (RejectOperatorInput()) return; scrolls++; effects.Text = $"clicks={clicks};scrolls={scrolls};drag=none"; };
        form.Controls.Add(input);
        form.Controls.Add(effects);
        form.Controls.Add(button);
        if (args.Contains("--selection-lists"))
        {
            var first = new ListBox { AccessibleName = "First list", Location = new Point(30, 330), Width = 170 };
            var second = new ListBox { AccessibleName = "Second list", Location = new Point(225, 330), Width = 170 };
            first.Items.AddRange(new object[] { "One", "Two" });
            second.Items.AddRange(new object[] { "Three", "Other list only" });
            first.SelectedIndex = second.SelectedIndex = 0;
            form.Controls.Add(first);
            form.Controls.Add(second);
        }
        form.ActiveControl = input;
        input.TextChanged += (_, _) => { if (state is { } inputState) Interlocked.Increment(ref inputState.InputChangeCount); };
        if (!args.Contains("--no-sensitive"))
            form.Controls.Add(new TextBox { Name = "fixture-password", UseSystemPasswordChar = true, AccessibleName = "Fixture protected password", Location = new Point(30, 260), Width = 260, Text = "fixture-secret-not-for-capture" });
        form.Controls.Add(details);

        state = new FixtureControlState(form, input, button);
        FixtureControlState controlState = state;
        if (controlPipe is { Length: > 0 })
        {
            // The pipe starts from Shown so the window handle exists, in every mode
            // (cooperative and plain observation), not only for cooperative fixtures.
            form.Shown += (_, _) =>
            {
                var thread = new Thread(() => RunControlPipe(controlPipe, controlState)) { IsBackground = true };
                thread.Start();
            };
        }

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
            // Closed background UIA semantic action matrix: buttons, checkboxes, radio/selection,
            // combo/list selection, menus, editable/disabled/read-only controls, duplicate labels.
            form.Height = 920;
            var menu = new MenuStrip { Name = "fixture-menu" };
            var fileMenu = new ToolStripMenuItem("File") { Name = "fixture-menu-file", AccessibleName = "File menu" };
            fileMenu.DropDownItems.Add(new ToolStripMenuItem("Open") { Name = "fixture-menu-open", AccessibleName = "Open menu item" });
            menu.Items.Add(fileMenu);
            form.MainMenuStrip = menu;
            form.Controls.Add(menu);
            var checkbox = new CheckBox { Name = "fixture-checkbox", AccessibleName = "Fixture checkbox", Text = "Enable option", Location = new Point(30, 580), Width = 180 };
            var radioA = new RadioButton { Name = "fixture-radio-a", AccessibleName = "Fixture option A", Text = "Option A", Location = new Point(220, 580), Width = 120 };
            var radioB = new RadioButton { Name = "fixture-radio-b", AccessibleName = "Fixture option B", Text = "Option B", Location = new Point(350, 580), Width = 120 };
            radioA.Checked = true;
            var combo = new ComboBox { Name = "fixture-combo", AccessibleName = "Fixture combo", DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(30, 620), Width = 180 };
            combo.Items.AddRange(new object[] { "Alpha", "Beta", "Gamma" }); combo.SelectedIndex = 0;
            var list = new ListBox { Name = "fixture-list", AccessibleName = "Fixture list", Location = new Point(230, 620), Width = 180, Height = 80, IntegralHeight = false };
            for (int item = 1; item <= 30; item++) list.Items.Add($"Item {item:D2}");
            list.SelectedIndex = 0;
            var singleLine = new TextBox { Name = "fixture-single-line", AccessibleName = "Fixture single line", Location = new Point(430, 620), Width = 220, Text = "initial-value" };
            var readOnly = new TextBox { Name = "fixture-readonly", AccessibleName = "Fixture read-only", Location = new Point(430, 655), Width = 220, Text = "read-only-value", ReadOnly = true };
            var disabledButton = new Button { Name = "fixture-disabled-button", AccessibleName = "Fixture disabled button", Text = "Disabled", Location = new Point(430, 690), Width = 140, Enabled = false };
            var duplicateA = new Button { Name = "fixture-duplicate-a", AccessibleName = "Fixture duplicate action", Text = "Duplicate A", Location = new Point(30, 720), Width = 140 };
            var duplicateB = new Button { Name = "fixture-duplicate-b", AccessibleName = "Fixture duplicate action", Text = "Duplicate B", Location = new Point(190, 720), Width = 140 };
            var expander = new Button { Name = "fixture-expander", AccessibleName = "Fixture details expander", Text = "Advanced", Location = new Point(350, 720), Width = 140 };
            expander.Click += (_, _) => { if (RejectOperatorInput()) return; checkbox.Checked = !checkbox.Checked; };
            combo.SelectedIndexChanged += (_, _) => { if (RejectOperatorInput()) return; RefreshCoopStatus(); };
            list.SelectedIndexChanged += (_, _) => { if (RejectOperatorInput()) return; RefreshCoopStatus(); };
            form.Controls.Add(checkbox); form.Controls.Add(radioA); form.Controls.Add(radioB); form.Controls.Add(combo); form.Controls.Add(list);
            form.Controls.Add(singleLine); form.Controls.Add(readOnly); form.Controls.Add(disabledButton); form.Controls.Add(duplicateA); form.Controls.Add(duplicateB); form.Controls.Add(expander);
            // M6 multi-control matrix additions: custom-painted canvas, delayed UI, reverted token,
            // duplicate token labels and test-only protected-content affinity. Existing controls keep
            // their names, accessible names and geometry above.
            form.Height = 1060;
            var canvas = new Panel { Name = "fixture-canvas", AccessibleName = "Fixture canvas", Location = new Point(30, 770), Width = 220, Height = 120, BackColor = Color.FromArgb(18, 40, 70), AccessibleRole = AccessibleRole.Graphic };
            canvas.Paint += (_, e) =>
            {
                using var brush = new SolidBrush(Color.FromArgb(230, 180, 40));
                e.Graphics.FillEllipse(brush, 30, 25, 70, 70);
                using var line = new Pen(Color.White, 3);
                e.Graphics.DrawLine(line, 110, 30, 190, 90);
            };
            var delayedStatus = new Label { Name = "fixture-delayed-status", Text = "delayed=ready", AutoSize = true, ForeColor = Color.White, Location = new Point(270, 770) };
            var delayedButton = new Button { Name = "fixture-delayed-button", AccessibleName = "Fixture delayed action", Text = "Delayed update", Location = new Point(270, 800), Width = 170, Height = 32 };
            var delayTimer = new System.Windows.Forms.Timer { Interval = 700 };
            delayTimer.Tick += (_, _) => { delayTimer.Stop(); delayedStatus.Text = "delayed=done"; };
            delayedButton.Click += (_, _) => { if (RejectOperatorInput()) return; delayedStatus.Text = "delayed=pending"; delayTimer.Stop(); delayTimer.Start(); };
            var revertStatus = new Label { Name = "fixture-revert-status", Text = "reverts=0;value=initial", AutoSize = true, ForeColor = Color.White, Location = new Point(270, 850) };
            var revertEditor = new TextBox { Name = "fixture-revert-editor", AccessibleName = "Fixture revert editor", Location = new Point(270, 880), Width = 220, Text = "initial" };
            int reverts = 0; bool reverting = false;
            var revertTimer = new System.Windows.Forms.Timer { Interval = 350 };
            revertTimer.Tick += (_, _) => { revertTimer.Stop(); reverting = true; revertEditor.Text = "initial"; reverting = false; reverts++; revertStatus.Text = $"reverts={reverts};value=initial"; };
            revertEditor.TextChanged += (_, _) => { if (reverting || RejectOperatorInput()) return; revertTimer.Stop(); revertTimer.Start(); };
            var tokenA = new Label { Name = "fixture-token-a", AccessibleName = "Fixture duplicate token", Text = "TOKEN-DUPLICATE", AutoSize = true, ForeColor = Color.Gold, Location = new Point(510, 770) };
            var tokenB = new Label { Name = "fixture-token-b", AccessibleName = "Fixture duplicate token", Text = "TOKEN-DUPLICATE", AutoSize = true, ForeColor = Color.Gold, Location = new Point(510, 800) };
            form.FormClosed += (_, _) => { delayTimer.Dispose(); revertTimer.Dispose(); };
            form.Controls.Add(canvas); form.Controls.Add(delayedStatus); form.Controls.Add(delayedButton);
            form.Controls.Add(revertStatus); form.Controls.Add(revertEditor); form.Controls.Add(tokenA); form.Controls.Add(tokenB);
            controlState.Tabs = tabs; controlState.EditorA = editorA; controlState.EditorB = editorB;
            controlState.Unsaved = unsaved; controlState.Refresh = RefreshCoopStatus;
            if (modalOnStart) form.Shown += (_, _) => { using var modal = new Form { Name = "fixture-modal", Text = "Fixture Modal", Width = 280, Height = 160, StartPosition = FormStartPosition.CenterParent }; modal.Controls.Add(new Label { Text = "Cooperative modal", AutoSize = true, Location = new Point(20, 20) }); modal.ShowDialog(form); };
            RefreshCoopStatus();
        }

        if (simulateProtected)
            form.Shown += (_, _) => { try { _ = SetWindowDisplayAffinity(form.Handle, 0x00000011); } catch { } };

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

    [DllImport("user32.dll")]
    private static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);

    private static bool RejectOperatorInput()
    {
        lock (Sync)
        {
            if (!cooperativeReserved) return false;
            operatorRejected++;
            return true;
        }
    }

    private static void RunControlPipe(string pipeName, FixtureControlState state)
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
                    // Only the first token is the command; arguments keep their original case.
                    string trimmed = line.Trim();
                    int separator = trimmed.IndexOf(' ');
                    string command = (separator < 0 ? trimmed : trimmed[..separator]).ToUpperInvariant();
                    string argument = separator < 0 ? string.Empty : trimmed[(separator + 1)..].Trim();

                    if (command is "STATUS" or "RESERVE" or "RELEASE")
                    {
                        if (state.Tabs is { } tabs && state.EditorA is { } editorA && state.EditorB is { } editorB && state.Unsaved is { } unsaved && state.Refresh is { } refresh)
                        {
                            if (command == "RESERVE") { lock (Sync) cooperativeReserved = true; }
                            else if (command == "RELEASE") { lock (Sync) cooperativeReserved = false; }
                            string? cooperativeReply = TryMarshal(state.Form, () =>
                            {
                                refresh();
                                string selected = tabs.SelectedIndex == 0 ? "document-a" : "document-b";
                                bool reserved; int rejected, unrelated;
                                lock (Sync) { reserved = cooperativeReserved; rejected = operatorRejected; unrelated = Volatile.Read(ref unrelatedAppEvents); }
                                // The control channel never returns editor contents, a token or an expected result.
                                return JsonSerializer.Serialize(new
                                {
                                    ok = true, reserved, selectedDocument = selected,
                                    editors = new[] { new { name = editorA.Name, length = editorA.TextLength, modified = unsaved.Contains("document-a") }, new { name = editorB.Name, length = editorB.TextLength, modified = unsaved.Contains("document-b") } },
                                    operatorInputRejected = rejected, unrelatedAppEvents = unrelated,
                                    unsaved = unsaved.Contains(selected), open = !state.Form.IsDisposed
                                });
                            });
                            writer.WriteLine(cooperativeReply ?? ControlMarshalTimeoutReply);
                            continue;
                        }
                        if (command == "STATUS")
                        {
                            string? statusReply = TryMarshal(state.Form, () => JsonSerializer.Serialize(new
                            {
                                ok = true, reserved = false, open = !state.Form.IsDisposed,
                                processId = Environment.ProcessId, mainWindowHandle = state.Form.Handle.ToInt64()
                            }));
                            writer.WriteLine(statusReply ?? ControlMarshalTimeoutReply);
                            continue;
                        }
                        writer.WriteLine(JsonSerializer.Serialize(new { ok = false, code = "COOPERATIVE_CONTROLS_UNAVAILABLE" }));
                        continue;
                    }

                    if (command == "PROBE")
                    {
                        writer.WriteLine(TryMarshal(state.Form, () => Probe(state)) ?? ControlMarshalTimeoutReply);
                        continue;
                    }
                    if (command == "FOCUS")
                    {
                        writer.WriteLine(Focus(state));
                        continue;
                    }
                    if (command == "MOVE")
                    {
                        writer.WriteLine(Move(state, argument));
                        continue;
                    }
                    if (command == "SEND-KEY")
                    {
                        writer.WriteLine(SendKey(state, argument));
                        continue;
                    }
                    writer.WriteLine(JsonSerializer.Serialize(new { ok = false, code = "UNKNOWN_CONTROL_COMMAND" }));
                }
            }
            catch { Thread.Sleep(100); }
        }
    }

    private static readonly string ControlMarshalTimeoutReply = JsonSerializer.Serialize(new { ok = false, code = "CONTROL_MARSHAL_TIMEOUT" });

    // Every control-state read/write is marshalled to the UI thread and bounded, so a hung
    // window can never hang the control pipe indefinitely.
    private static string? TryMarshal(Form form, Func<string> work)
    {
        bool abandoned = false;
        string? result = null;
        Exception? failure = null;
        if (form.IsDisposed || !form.IsHandleCreated) return null;
        IAsyncResult pending;
        try
        {
            pending = form.BeginInvoke((Action)(() =>
            {
                if (abandoned) return;
                try { result = work(); }
                catch (Exception ex) { failure = ex; }
            }));
        }
        catch { return null; }
        if (!pending.AsyncWaitHandle.WaitOne(ControlMarshalTimeoutMs))
        {
            abandoned = true;
            return null;
        }
        try { form.EndInvoke(pending); } catch (Exception ex) { failure = ex; }
        if (failure is not null) return JsonSerializer.Serialize(new { ok = false, code = "CONTROL_ERROR", message = failure.Message });
        return result;
    }

    private static string Probe(FixtureControlState state)
    {
        Form form = state.Form;
        string processStartUtcTicks = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString();
        _ = GetWindowRect(form.Handle, out NativeRect windowRect);
        Rectangle workArea = SystemInformation.WorkingArea;
        uint clipboardSequence = GetClipboardSequenceNumber();
        bool clipboardSequenceAvailable = clipboardSequence != 0;
        string? clipboardHash = null;
        if (clipboardSequenceAvailable)
        {
            // Bounded retries: a locked clipboard can take ~1 s per failed attempt, so the
            // retry budget must stay well inside the 2 s marshal timeout. An unreadable
            // clipboard is reported as unavailable (null hash), never as an unchanged value.
            string? clipboardText = null;
            var clipboardBudget = Stopwatch.StartNew();
            for (int attempt = 0; attempt < 5 && clipboardText is null; attempt++)
            {
                try { clipboardText = Clipboard.ContainsText() ? Clipboard.GetText() : string.Empty; }
                catch
                {
                    if (clipboardBudget.ElapsedMilliseconds >= ClipboardReadBudgetMs) break;
                    Thread.Sleep(20);
                }
            }
            if (clipboardText is not null)
                clipboardHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(clipboardText))).ToLowerInvariant();
        }
        _ = GetCursorPos(out NativePoint cursor);
        return JsonSerializer.Serialize(new
        {
            ok = true,
            processId = Environment.ProcessId,
            processStartUtcTicks,
            mainWindowHandle = form.Handle.ToInt64(),
            windowRect = new { left = windowRect.Left, top = windowRect.Top, right = windowRect.Right, bottom = windowRect.Bottom },
            workArea = new { left = workArea.Left, top = workArea.Top, right = workArea.Right, bottom = workArea.Bottom },
            inputText = state.Input.Text,
            inputLength = state.Input.TextLength,
            inputChangeCount = Volatile.Read(ref state.InputChangeCount),
            buttonClickCount = Volatile.Read(ref state.ButtonClickCount),
            keyDownCount = Volatile.Read(ref state.KeyDownCount),
            foregroundWindowHandle = GetForegroundWindow().ToInt64(),
            cursorX = cursor.X,
            cursorY = cursor.Y,
            clipboardSequence,
            clipboardSequenceAvailable,
            clipboardHash,
            clipboardHashAvailable = clipboardHash is not null
        });
    }

    private static string Focus(FixtureControlState state)
    {
        Form form = state.Form;
        long handle = form.Handle.ToInt64();
        string? focusReply = TryMarshal(form, () =>
        {
            IntPtr foreground = GetForegroundWindow();
            uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out _);
            uint currentThread = GetCurrentThreadId();
            bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
            try
            {
                _ = SetForegroundWindow(form.Handle);
                form.Activate();
                state.Input.Focus();
            }
            finally
            {
                if (attached) _ = AttachThreadInput(currentThread, foregroundThread, false);
            }
            return GetForegroundWindow() == form.Handle ? "focused" : "pending";
        });
        if (focusReply is null) return ControlMarshalTimeoutReply;
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(2000);
        while (DateTime.UtcNow < deadline)
        {
            if (GetForegroundWindow().ToInt64() == handle)
                return JsonSerializer.Serialize(new { ok = true, foregroundWindowHandle = handle });
            Thread.Sleep(50);
        }
        return JsonSerializer.Serialize(new { ok = false, code = "FOREGROUND_UNAVAILABLE" });
    }

    private static string Move(FixtureControlState state, string argument)
    {
        string[] parts = argument.Split(',');
        if (parts.Length != 2
            || !int.TryParse(parts[0].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int x)
            || !int.TryParse(parts[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int y))
            return JsonSerializer.Serialize(new { ok = false, code = "INVALID_ARGUMENT" });
        x = Math.Clamp(x, -30000, 30000);
        y = Math.Clamp(y, -30000, 30000);
        string? moveReply = TryMarshal(state.Form, () =>
        {
            state.Form.Location = new Point(x, y);
            _ = GetWindowRect(state.Form.Handle, out NativeRect rect);
            return JsonSerializer.Serialize(new { ok = true, windowRect = new { left = rect.Left, top = rect.Top, right = rect.Right, bottom = rect.Bottom } });
        });
        return moveReply ?? ControlMarshalTimeoutReply;
    }

    private static string SendKey(FixtureControlState state, string argument)
    {
        if (!int.TryParse(argument.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int vk) || vk < 0 || vk > 255)
            return JsonSerializer.Serialize(new { ok = false, code = "INVALID_ARGUMENT" });
        // Only ever inject into this fixture's own window; never another app's.
        if (GetForegroundWindow() != state.Form.Handle)
            return JsonSerializer.Serialize(new { ok = false, code = "FOREGROUND_NOT_OPERATOR_FIXTURE" });
        int before = Volatile.Read(ref state.KeyDownCount);
        string? sent = TryMarshal(state.Form, () =>
        {
            keybd_event((byte)vk, 0, 0, UIntPtr.Zero);
            keybd_event((byte)vk, 0, KeyEventKeyUp, UIntPtr.Zero);
            return "sent";
        });
        if (sent is null) return ControlMarshalTimeoutReply;
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(2000);
        while (DateTime.UtcNow < deadline)
        {
            int current = Volatile.Read(ref state.KeyDownCount);
            if (current > before) return JsonSerializer.Serialize(new { ok = true, vk, keyDownCount = current });
            Thread.Sleep(20);
        }
        return JsonSerializer.Serialize(new { ok = false, vk, keyDownCount = Volatile.Read(ref state.KeyDownCount) });
    }

    private const int ControlMarshalTimeoutMs = 2000;
    private const int ClipboardReadBudgetMs = 1000;
    private const uint KeyEventKeyUp = 0x0002;

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out NativePoint point);
    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out NativeRect rect);
    [DllImport("user32.dll")] private static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);

    [StructLayout(LayoutKind.Sequential)]
    private struct NativePoint { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect { public int Left; public int Top; public int Right; public int Bottom; }
}

internal sealed class FixtureControlState(Form form, TextBox input, Button button)
{
    public Form Form { get; } = form;
    public TextBox Input { get; } = input;
    public Button Button { get; } = button;
    public TabControl? Tabs { get; set; }
    public TextBox? EditorA { get; set; }
    public TextBox? EditorB { get; set; }
    public HashSet<string>? Unsaved { get; set; }
    public Action? Refresh { get; set; }
    public int InputChangeCount;
    public int ButtonClickCount;
    public int KeyDownCount;
}
