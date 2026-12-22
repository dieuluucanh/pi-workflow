using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Windows.Automation;

namespace AppPilot.Helper;

internal sealed class WindowObservation(IObservationAuthorization authorization) : IAuthenticatedObservationBackend
{
    private const int NodeLimit = 256, DepthLimit = 12, MaxPixels = 16_000_000, MaxCaptureBytes = 8 * 1024 * 1024, MaxSnapshotBytes = 256 * 1024;
    private static readonly TimeSpan SnapshotBudget = TimeSpan.FromSeconds(2);
    private const uint DwmwaCloaked = 14, MonitorDefaultToNearest = 2;
    private const int PwRenderFullContent = 2;
    static WindowObservation() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }

    internal IReadOnlyList<WindowEntry> Enumerate(string requestedCanonicalAppId)
    {
        if (string.IsNullOrWhiteSpace(requestedCanonicalAppId) || requestedCanonicalAppId.Length > 128) return Array.Empty<WindowEntry>();
        var handles = new List<IntPtr>();
        EnumWindows((hwnd, _) => { handles.Add(hwnd); return true; }, IntPtr.Zero);
        var result = new List<WindowEntry>();
        foreach (var hwnd in handles)
        {
            var entry = Describe(hwnd);
            if (entry is null || !StringComparer.OrdinalIgnoreCase.Equals(entry.Identity.App.CanonicalId, requestedCanonicalAppId)) continue;
            if (!authorization.Allows("enumerate", entry.Identity.App.CanonicalId, entry.Identity.ProcessId, entry.Identity.ProcessStartUtcTicks)) continue;
            result.Add(entry);
            if (result.Count >= 64) break;
        }
        return result;
    }

    internal IReadOnlyList<WindowEntry> EnumerateProcess(string requestedCanonicalAppId, int requestedProcessId, long requestedStartUtcTicks)
    {
        if (string.IsNullOrWhiteSpace(requestedCanonicalAppId) || requestedCanonicalAppId.Length > 256 || requestedProcessId <= 0 ||
            !authorization.Allows("enumerate", requestedCanonicalAppId, requestedProcessId, requestedStartUtcTicks)) return Array.Empty<WindowEntry>();
        var result = new List<WindowEntry>();
        bool complete = EnumWindows((hwnd, _) =>
        {
            GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid != requestedProcessId) return true; // Do not inspect unrelated process/window identities.
            var entry = Describe(hwnd);
            if (entry is not null && EligibleWindow(hwnd, entry) && entry.Identity.ProcessId == requestedProcessId && entry.Identity.ProcessStartUtcTicks == requestedStartUtcTicks &&
                StringComparer.OrdinalIgnoreCase.Equals(entry.Identity.App.CanonicalId, requestedCanonicalAppId)) result.Add(entry);
            return result.Count < 65;
        }, IntPtr.Zero);
        if (!complete || result.Count > 64) throw new InvalidOperationException("APPROVED_WINDOW_ENUMERATION_UNVERIFIABLE_OR_AMBIGUOUS");
        return result;
    }

    internal Snapshot Observe(WindowIdentity target)
    {
        var window = ValidateCurrent(target);
        Demand("observe", window.Identity);
        EnsureSafeContext(window.Identity);
        if (!window.Identity.App.Verified) return new Snapshot(window, Array.Empty<UiaNode>(), false, "PACKAGED_IDENTITY_UNAVAILABLE");
        var nodes = new List<UiaNode>();
        bool truncated = false;
        try
        {
            var root = AutomationElement.FromHandle(new IntPtr(target.Handle));
            var walker = TreeWalker.ControlViewWalker;
            var timer = Stopwatch.StartNew();
            Walk(root, 0, walker, nodes, ref truncated, timer);
            int bytes = nodes.Sum(n => System.Text.Encoding.UTF8.GetByteCount(n.ControlType) + System.Text.Encoding.UTF8.GetByteCount(n.Name) + 64);
            if (timer.Elapsed > SnapshotBudget) return new Snapshot(window, Array.Empty<UiaNode>(), true, "UIA_TIME_LIMIT_OR_UNVERIFIABLE");
            Demand("observe", window.Identity);
            if (bytes > MaxSnapshotBytes) return new Snapshot(window, Array.Empty<UiaNode>(), true, "UIA_BYTE_LIMIT");
            return new Snapshot(window, nodes, truncated, truncated ? "UIA_SNAPSHOT_INCOMPLETE" : null);
        }
        catch (ElementNotAvailableException) { throw new InvalidOperationException("STALE_WINDOW"); }
        catch (UnauthorizedAccessException) { throw new InvalidOperationException("UIA_ACCESS_DENIED"); }
        catch (COMException) { throw new InvalidOperationException("UIA_UNAVAILABLE"); }
    }

    internal CapturedFrame Capture(WindowIdentity target)
    {
        var window = ValidateCurrent(target);
        Demand("capture", window.Identity);
        EnsureSafeContext(window.Identity);
        if (!window.Identity.App.Verified) throw new InvalidOperationException("PACKAGED_IDENTITY_UNAVAILABLE");
        EnsureCaptureSurface(window);
        if (!GetWindowDisplayAffinity(new IntPtr(target.Handle), out uint affinity)) throw new InvalidOperationException("CAPTURE_PROTECTION_UNVERIFIABLE");
        if (affinity != 0) throw new InvalidOperationException("PROTECTED_CONTENT");
        var snapshot = Observe(target);
        if (snapshot.BlockedReason is not null) throw new InvalidOperationException(snapshot.BlockedReason);
        int width = window.Bounds.Width, height = window.Bounds.Height;
        if ((long)width * height > MaxPixels) throw new InvalidOperationException("IMAGE_PIXEL_LIMIT");
        // Opaque RGB only: Format32bppRgb has no meaningful alpha channel, so a GDI
        // PrintWindow result that leaves alpha untouched cannot be mistaken for blank.
        // The clear colour is the "unpainted" sentinel; only painted RGB content passes.
        using var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.Clear(Color.Black);
            var hdc = graphics.GetHdc();
            try { if (!PrintWindow(new IntPtr(target.Handle), hdc, PwRenderFullContent)) throw new InvalidOperationException("PRINTWINDOW_FAILED"); }
            finally { graphics.ReleaseHdc(hdc); }
        }
        // Never accept a success-looking blank surface. A fully black result is the
        // unpainted sentinel and stays refused; a uniform non-black surface is treated
        // as painted because PrintWindow produced real content beyond the sentinel.
        if (!HasVisiblePixels(bitmap)) throw new InvalidOperationException("BLANK_OR_PROTECTED_CONTENT");
        int uiaContentNodes = snapshot.Nodes.Count(node => node.Depth > 0 && node.Bounds is not null);
        var clientRect = ClientRectangleInBitmap(new IntPtr(target.Handle), window);
        var fidelity = AnalyzeClientFidelity(bitmap, clientRect, uiaContentNodes);
        if (!fidelity.ok) throw new InvalidOperationException(fidelity.code ?? "CAPTURE_FIDELITY_UNPROVEN");
        using var stream = new MemoryStream();
        bitmap.Save(stream, ImageFormat.Png);
        if (stream.Length is <= 0 or > MaxCaptureBytes) throw new InvalidOperationException("IMAGE_BYTE_LIMIT");
        byte[] bytes = stream.ToArray();
        var after = ValidateCurrent(target);
        EnsureSafeContext(after.Identity);
        EnsureCaptureSurface(after);
        if (!GetWindowDisplayAffinity(new IntPtr(target.Handle), out affinity) || affinity != 0) throw new InvalidOperationException("CAPTURE_PROTECTION_UNVERIFIABLE");
        var afterSnapshot = Observe(target);
        Demand("capture", after.Identity);
        if (afterSnapshot.BlockedReason is not null || afterSnapshot.Truncated) throw new InvalidOperationException(afterSnapshot.BlockedReason ?? "UIA_SNAPSHOT_INCOMPLETE");
        var protectedRegions = afterSnapshot.Nodes.Where(n => n.IsPassword && !n.IsOffscreen).Select(n => n.Bounds ?? throw new InvalidOperationException("PROTECTED_REGION_BOUNDS_UNAVAILABLE")).ToArray();
        if (after.Bounds != window.Bounds || after.Monitor?.DpiX != window.Monitor?.DpiX || after.Monitor?.DpiY != window.Monitor?.DpiY || after.Identity != window.Identity) throw new InvalidOperationException("FRAME_CHANGED_DURING_CAPTURE");
        long capturedAt = DateTime.UtcNow.Ticks;
        string frame = Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes($"{target.ProcessId}:{target.ProcessStartUtcTicks}:{target.Handle}:{window.Bounds}:{window.Monitor?.DpiX}:{window.Monitor?.DpiY}:{capturedAt}"))).ToLowerInvariant();
        return new CapturedFrame(frame, capturedAt, window.Bounds, window.Monitor, width, height, "image/png", bytes, 1, protectedRegions, "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown");
    }

    private void Demand(string operation, WindowIdentity identity)
    {
        if (!authorization.Allows(operation, identity.App.CanonicalId, identity.ProcessId, identity.ProcessStartUtcTicks)) throw new InvalidOperationException("NO_LIVE_OBSERVATION_GRANT");
    }

    private static void Walk(AutomationElement element, int depth, TreeWalker walker, List<UiaNode> nodes, ref bool truncated, Stopwatch timer)
    {
        if (depth > DepthLimit || nodes.Count >= NodeLimit || timer.Elapsed > SnapshotBudget) { truncated = true; return; }
        try
        {
            var current = element.Current;
            var r = current.BoundingRectangle;
            var bounds = r.IsEmpty ? null : new PhysicalRect((int)r.Left, (int)r.Top, (int)r.Width, (int)r.Height);
            nodes.Add(new UiaNode(depth, current.ControlType?.ProgrammaticName ?? "unknown", "[REDACTED]", current.IsPassword, current.IsOffscreen, bounds));
            for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child))
            {
                if (nodes.Count >= NodeLimit) { truncated = true; break; }
                Walk(child, depth + 1, walker, nodes, ref truncated, timer);
            }
        }
        catch (ElementNotAvailableException) { truncated = true; }
    }

    internal sealed record CaptureDiagnostic(bool printed, bool cloaked, uint affinity, int clientWidth, int clientHeight, int sampled, int nonBlack, int distinct, int uiaNodes, int uiaContentNodes, int passwordNodes, string? code);

    /// <summary>Human-only aggregate diagnostic. Never returns pixels, titles or per-element labels.</summary>
    internal CaptureDiagnostic Diagnose(WindowIdentity target)
    {
        var window = ValidateCurrent(target);
        Demand("capture", window.Identity);
        EnsureSafeContext(window.Identity);
        int width = window.Bounds.Width, height = window.Bounds.Height;
        if ((long)width * height > MaxPixels) throw new InvalidOperationException("IMAGE_PIXEL_LIMIT");
        using var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
        bool printed;
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.Clear(Color.Black);
            var hdc = graphics.GetHdc();
            try { printed = PrintWindow(new IntPtr(target.Handle), hdc, PwRenderFullContent); }
            finally { graphics.ReleaseHdc(hdc); }
        }
        Snapshot? snapshot = null; string? code = null;
        try { snapshot = Observe(target); } catch (InvalidOperationException error) { code = error.Message; }
        int uiaNodes = snapshot?.Nodes.Count ?? 0;
        int content = snapshot?.Nodes.Count(node => node.Depth > 0 && node.Bounds is not null) ?? 0;
        int passwords = snapshot?.Nodes.Count(node => node.IsPassword) ?? 0;
        var client = ClientRectangleInBitmap(new IntPtr(target.Handle), window);
        var analysis = AnalyzeClientFidelity(bitmap, client, content);
        code ??= analysis.code;
        if (code is null && !printed) code = "PRINTWINDOW_FAILED";
        bool cloaked = DwmGetWindowAttribute(new IntPtr(target.Handle), DwmwaCloaked, out int cloakedValue, sizeof(int)) == 0 && cloakedValue != 0;
        bool affinityKnown = GetWindowDisplayAffinity(new IntPtr(target.Handle), out uint affinity);
        return new CaptureDiagnostic(printed, cloaked, affinityKnown ? affinity : uint.MaxValue, client.Width, client.Height, analysis.sampled, analysis.nonBlack, analysis.distinct, uiaNodes, content, passwords, code);
    }

    /// <summary>Client-area fidelity: a painted frame with a black client is not usable content,
    /// and missing UIA content is never silently accepted. Aggregate counts only; no pixels leave.</summary>
    internal static (bool ok, string? code, int sampled, int nonBlack, int distinct) AnalyzeClientFidelity(Bitmap bitmap, Rectangle client, int uiaContentNodes)
    {
        if (uiaContentNodes < 1) return (false, "UIA_CONTENT_UNVERIFIED", 0, 0, 0);
        if (client.Width <= 0 || client.Height <= 0 || client.X < 0 || client.Y < 0 || client.Right > bitmap.Width || client.Bottom > bitmap.Height) return (false, "CAPTURE_FIDELITY_UNPROVEN", 0, 0, 0);
        int samples = 0, nonBlack = 0;
        var colors = new HashSet<int>();
        int stepX = Math.Max(1, client.Width / 64), stepY = Math.Max(1, client.Height / 64);
        var data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, bitmap.PixelFormat);
        try
        {
            int stride = Math.Abs(data.Stride);
            for (int y = client.Top; y < client.Bottom; y += stepY)
            {
                int row = data.Stride < 0 ? bitmap.Height - 1 - y : y;
                for (int x = client.Left; x < client.Right; x += stepX)
                {
                    IntPtr p = IntPtr.Add(data.Scan0, row * stride + x * 4);
                    int b = Marshal.ReadByte(p), g = Marshal.ReadByte(p, 1), r = Marshal.ReadByte(p, 2);
                    samples++;
                    if (b != 0 || g != 0 || r != 0) { nonBlack++; colors.Add((r << 16) | (g << 8) | b); }
                }
            }
        }
        finally { bitmap.UnlockBits(data); }
        if (samples < 1) return (false, "CAPTURE_FIDELITY_UNPROVEN", samples, nonBlack, colors.Count);
        bool ok = nonBlack * 100 >= samples * 2 && (colors.Count >= 2 || nonBlack * 100 >= samples * 50);
        return (ok, ok ? null : "CAPTURE_FIDELITY_UNPROVEN", samples, nonBlack, colors.Count);
    }

    private static Rectangle ClientRectangleInBitmap(IntPtr hwnd, WindowEntry window)
    {
        if (!GetClientRect(hwnd, out var client)) throw new InvalidOperationException("CAPTURE_FIDELITY_UNPROVEN");
        var origin = new NativePoint { X = 0, Y = 0 };
        if (!ClientToScreen(hwnd, ref origin)) throw new InvalidOperationException("CAPTURE_FIDELITY_UNPROVEN");
        return new Rectangle(origin.X - window.Bounds.X, origin.Y - window.Bounds.Y, client.Right - client.Left, client.Bottom - client.Top);
    }

    /// <summary>Bounded opaque-RGB content check. Any non-black pixel (including sparse
    /// painted content that a diagonal sample would miss) counts as painted; an entirely
    /// black bitmap is the refused unpainted sentinel. Small images are scanned fully;
    /// large images use a bounded grid plus border rows/columns.</summary>
    internal static bool HasVisiblePixels(Bitmap bitmap)
    {
        int width = bitmap.Width, height = bitmap.Height;
        if (width < 1 || height < 1) return false;
        var rect = new Rectangle(0, 0, width, height);
        // Lock the bitmap's own format and read only the 3 colour bytes (BGRA/BGR order):
        // 32bppRgb's unused 4th byte and 32bppArgb's alpha are never content authority.
        var data = bitmap.LockBits(rect, ImageLockMode.ReadOnly, bitmap.PixelFormat);
        try
        {
            int stride = data.Stride, rowStride = Math.Abs(stride);
            IntPtr RowStart(int y) => stride >= 0 ? IntPtr.Add(data.Scan0, y * stride) : IntPtr.Add(data.Scan0, (height - 1 - y) * rowStride);
            bool Painted(int x, int y)
            {
                IntPtr p = IntPtr.Add(RowStart(y), x * 4);
                return Marshal.ReadByte(p) != 0 || Marshal.ReadByte(p, 1) != 0 || Marshal.ReadByte(p, 2) != 0;
            }
            long area = (long)width * height;
            if (area <= 2_000_000)
            {
                for (int y = 0; y < height; y++) for (int x = 0; x < width; x++) if (Painted(x, y)) return true;
                return false;
            }
            int step = Math.Max(1, (int)Math.Ceiling(Math.Sqrt(area / 262_144d)));
            for (int y = 0; y < height; y += step) for (int x = 0; x < width; x += step) if (Painted(x, y)) return true;
            for (int x = 0; x < width; x++) if (Painted(x, 0) || Painted(x, height - 1)) return true;
            for (int y = 0; y < height; y++) if (Painted(0, y) || Painted(width - 1, y)) return true;
            return false;
        }
        finally { bitmap.UnlockBits(data); }
    }

    private static WindowEntry? Describe(IntPtr hwnd)
    {
        if (!IsWindow(hwnd)) return null;
        GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid == 0) return null;
        try
        {
            using var process = Process.GetProcessById((int)pid);
            long start = process.StartTime.ToUniversalTime().Ticks;
            string? exe = null;
            AppIdentity identity;
            try { exe = Path.GetFullPath(process.MainModule?.FileName ?? throw new InvalidOperationException()); }
            catch { /* Packaged identity is queried below; never substitute a window title or package host path. */ }
            var package = QueryPackageIdentity(process.Handle);
            if (package.IsPackaged)
                identity = package.AppId is { Length: > 0 } appId && package.Family is { Length: > 0 } family
                    ? new AppIdentity("packaged", $"PACKAGE:{appId}", null, family)
                    : new AppIdentity("packaged", "UNSUPPORTED:PACKAGED_IDENTITY", null, package.Family, false);
            else if (exe is not null) identity = new AppIdentity("win32", exe.ToUpperInvariant(), exe, null);
            else return null;
            var rect = GetRect(hwnd);
            if (DwmGetWindowAttribute(hwnd, DwmwaCloaked, out int cloaked, sizeof(int)) != 0) return null;
            var monitor = MonitorFromWindow(hwnd, MonitorDefaultToNearest);
            MonitorInfo? monitorInfo = monitor == IntPtr.Zero ? null : GetMonitor(monitor);
            return new WindowEntry(new WindowIdentity((int)pid, start, hwnd.ToInt64(), identity), "[REDACTED]", IsWindowVisible(hwnd), IsIconic(hwnd), GetForegroundWindow() == hwnd, cloaked != 0, rect, monitorInfo);
        }
        catch { return null; }
    }

    IReadOnlyList<WindowEntry> IAuthenticatedObservationBackend.EnumerateProcess(string app, int processId, long processStartUtcTicks) => EnumerateProcess(app, processId, processStartUtcTicks);
    WindowEntry IAuthenticatedObservationBackend.ValidateCurrent(WindowIdentity target) => ValidateCurrent(target);
    Snapshot IAuthenticatedObservationBackend.Observe(WindowIdentity target) => Observe(target);
    CapturedFrame IAuthenticatedObservationBackend.Capture(WindowIdentity target) => Capture(target);
    void IAuthenticatedObservationBackend.EnsureTargetSet(WindowIdentity target) => EnsureTargetSet(target);

    internal void EnsureTargetSet(WindowIdentity target)
    {
        var matches = EnumerateProcess(target.App.CanonicalId, target.ProcessId, target.ProcessStartUtcTicks);
        bool present = false;
        foreach (var match in matches) if (match.Identity == target) { present = true; break; }
        if (!present) throw new InvalidOperationException("APPROVED_TARGET_SET_CHANGED");
        EnsureNoCompetingWindow(target);
    }

    private static bool HasOwnedModal(IntPtr target)
    {
        bool competing = false;
        int visited = 0;
        bool enumerationSucceeded = EnumWindows((hwnd, _) =>
        {
            if (++visited > 4096) return false;
            if (hwnd == target || !IsWindowVisible(hwnd)) return true;
            // Only an owned/modal window of the exact target competes; an independent same-PID window does not.
            if (GetWindow(hwnd, GwOwner) != target) return true;
            competing = true;
            return true;
        }, IntPtr.Zero);
        if (!enumerationSucceeded) throw new InvalidOperationException("MODAL_STATE_UNVERIFIABLE");
        return competing;
    }

    internal static void EnsureNoCompetingWindow(WindowIdentity target)
    {
        if (HasOwnedModal(new IntPtr(target.Handle))) throw new InvalidOperationException("UNAPPROVED_MODAL_OR_WINDOW");
    }

    /// <summary>The same eligibility rule as the JS inventory: visible, titled, top-level, non-minimised, non-cloaked, positive bounds and a bounded DPI.</summary>
    private static bool EligibleWindow(IntPtr hwnd, WindowEntry entry)
    {
        if (!entry.Visible || entry.Minimized || entry.Cloaked) return false;
        if (GetWindowTextLength(hwnd) <= 0) return false;
        if (GetWindow(hwnd, GwOwner) != IntPtr.Zero) return false;
        if (entry.Monitor is null || entry.Bounds.Width <= 0 || entry.Bounds.Height <= 0) return false;
        return entry.Monitor.DpiX is >= 48 and <= 960 && entry.Monitor.DpiY is >= 48 and <= 960;
    }

    /// <summary>Pure capture preconditions: visible/minimised/cloaked, positive geometry and exact on-monitor containment including negative multi-DPI origins.</summary>
    internal static string? EvaluateCaptureWindow(WindowEntry w)
    {
        if (!w.Visible) return "WINDOW_NOT_VISIBLE";
        if (w.Minimized) return "WINDOW_MINIMIZED";
        if (w.Cloaked) return "WINDOW_CLOAKED";
        if (w.Monitor is null || w.Bounds.Width <= 0 || w.Bounds.Height <= 0) return "GEOMETRY_UNVERIFIABLE";
        var monitorBounds = w.Monitor.Bounds;
        if (w.Bounds.X < monitorBounds.X || w.Bounds.Y < monitorBounds.Y || (long)w.Bounds.X + w.Bounds.Width > (long)monitorBounds.X + monitorBounds.Width || (long)w.Bounds.Y + w.Bounds.Height > (long)monitorBounds.Y + monitorBounds.Height) return "WINDOW_NOT_FULLY_ON_VERIFIED_MONITOR";
        return null;
    }

    internal static void EnsureCaptureSurface(WindowEntry w)
    {
        var precondition = EvaluateCaptureWindow(w);
        if (precondition is not null) throw new InvalidOperationException(precondition);
        // PrintWindow does not prove visibility or exclude overlays. Reject any visible top-level
        // window above the target whose frame intersects it; API errors make coverage unknown.
        var target = new IntPtr(w.Identity.Handle);
        var zOrder = new List<IntPtr>();
        if (!EnumWindows((hwnd, _) => { zOrder.Add(hwnd); return zOrder.Count <= 4096; }, IntPtr.Zero) || zOrder.Count > 4096) throw new InvalidOperationException("OCCLUSION_UNVERIFIABLE");
        int targetIndex = zOrder.IndexOf(target);
        if (targetIndex < 0) throw new InvalidOperationException("TARGET_NOT_IN_Z_ORDER");
        for (int i = 0; i < targetIndex; i++)
        {
            var hwnd = zOrder[i];
            if (!IsWindow(hwnd)) throw new InvalidOperationException("OCCLUSION_UNVERIFIABLE");
            if (!IsWindowVisible(hwnd)) continue;
            if (!GetWindowRect(hwnd, out var rect)) throw new InvalidOperationException("OCCLUSION_UNVERIFIABLE");
            if (Intersects(w.Bounds, rect)) throw new InvalidOperationException("WINDOW_OCCLUDED");
        }
        if (!w.Foreground) throw new InvalidOperationException("FOREGROUND_DRIFT");
    }

    private static bool Intersects(PhysicalRect a, NativeRect b) => Math.Max(a.X, b.Left) < Math.Min((long)a.X + a.Width, b.Right) && Math.Max(a.Y, b.Top) < Math.Min((long)a.Y + a.Height, b.Bottom);

    internal readonly record struct InputPoint(int X, int Y, bool Inside, bool HitsTargetProcess);

    /// <summary>Pure input-surface decision. Keyboard input never requires full-window unocclusion.</summary>
    internal static string? EvaluateInputSurface(WindowEntry w, bool foregroundRequired, IReadOnlyList<InputPoint> points, bool ownedModal)
    {
        if (!w.Visible) return "WINDOW_NOT_VISIBLE";
        if (w.Minimized) return "WINDOW_MINIMIZED";
        if (w.Cloaked) return "WINDOW_CLOAKED";
        if (w.Monitor is null || w.Bounds.Width <= 0 || w.Bounds.Height <= 0) return "GEOMETRY_UNVERIFIABLE";
        if (foregroundRequired && !w.Foreground) return "FOREGROUND_DRIFT";
        if (ownedModal) return "UNAPPROVED_MODAL_OR_WINDOW";
        foreach (var point in points)
        {
            if (!point.Inside) return "INPUT_POINT_OUT_OF_BOUNDS";
            if (!point.HitsTargetProcess) return "POINT_COVERED";
        }
        return null;
    }

    /// <summary>Input surface: foreground/no-owned-modal always; only pointer points must be visible.</summary>
    internal static void EnsureInputSurface(WindowEntry w, (int X, int Y)? point, (int X, int Y)? endPoint = null, bool foregroundRequired = true)
    {
        var points = new List<InputPoint>();
        if (point is { } p) points.Add(InputPointAt(w, p.X, p.Y));
        if (endPoint is { } e) points.Add(InputPointAt(w, e.X, e.Y));
        var failure = EvaluateInputSurface(w, foregroundRequired, points, HasOwnedModal(new IntPtr(w.Identity.Handle)));
        if (failure is not null) throw new InvalidOperationException(failure);
    }

    private static InputPoint InputPointAt(WindowEntry w, int x, int y)
    {
        var inside = x >= w.Bounds.X && y >= w.Bounds.Y && (long)x < (long)w.Bounds.X + w.Bounds.Width && (long)y < (long)w.Bounds.Y + w.Bounds.Height;
        bool hits = false;
        if (inside)
        {
            var hit = WindowFromPoint(new POINT { X = x, Y = y });
            if (hit != IntPtr.Zero) { GetWindowThreadProcessId(hit, out uint pid); hits = pid == w.Identity.ProcessId; }
        }
        return new InputPoint(x, y, inside, hits);
    }

    internal static void EnsureSafeContext(WindowIdentity target)
    {
        int awareness = GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext());
        if (awareness == 0) throw new InvalidOperationException("DPI_AWARENESS_UNAWARE");
        if (awareness == 1) throw new InvalidOperationException("DPI_AWARENESS_SYSTEM_UNSUPPORTED");
        if (awareness != 2) throw new InvalidOperationException("PHYSICAL_DPI_CONTEXT_UNVERIFIABLE");
        IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
        if (desktop == IntPtr.Zero) throw new InvalidOperationException("INPUT_DESKTOP_UNAVAILABLE");
        try
        {
            var name = new System.Text.StringBuilder(256);
            if (!GetUserObjectInformation(desktop, 2, name, 512, out _)) throw new InvalidOperationException("INPUT_DESKTOP_UNVERIFIABLE");
            if (!StringComparer.Ordinal.Equals(name.ToString(), "Default")) throw new InvalidOperationException("SECURE_DESKTOP");
        }
        finally { CloseDesktop(desktop); }
        using var targetProcess = Process.GetProcessById(target.ProcessId);
        using var helperProcess = Process.GetCurrentProcess();
        if (helperProcess.SessionId != targetProcess.SessionId) throw new InvalidOperationException("SESSION_DISCONNECTED_OR_MISMATCH");
        uint activeSession = WTSGetActiveConsoleSessionId();
        if (activeSession == uint.MaxValue || activeSession != (uint)helperProcess.SessionId) throw new InvalidOperationException("SESSION_DISCONNECTED");
        if (!TryGetIntegrity(helperProcess.Handle, out int helperIntegrity) || !TryGetIntegrity(targetProcess.Handle, out int targetIntegrity)) throw new InvalidOperationException("INTEGRITY_UNVERIFIABLE");
        if (helperIntegrity != targetIntegrity) throw new InvalidOperationException("INTEGRITY_MISMATCH");
        if (helperIntegrity > 0x2000 || targetIntegrity > 0x2000) throw new InvalidOperationException("ELEVATED_PROCESS_BLOCKED");
    }

    private static bool TryGetIntegrity(IntPtr process, out int integrity)
    {
        integrity = 0;
        if (!OpenProcessToken(process, 0x0008, out var token)) return false;
        try
        {
            var data = new byte[1024];
            if (!GetTokenInformation(token, 25, data, data.Length, out int size) || size < 16) return false;
            IntPtr sid = Marshal.ReadIntPtr(data, 0);
            if (sid == IntPtr.Zero) return false;
            int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
            if (count <= 0) return false;
            integrity = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
            return true;
        }
        finally { CloseHandle(token); }
    }

    private static (bool IsPackaged, string? Family, string? AppId) QueryPackageIdentity(IntPtr process)
    {
        uint length = 0;
        int rc = GetPackageFamilyName(process, ref length, null);
        if (rc == 15700) return (false, null, null); // APPMODEL_ERROR_NO_PACKAGE
        if (rc != 122 || length is 0 or > 256) return (true, null, null);
        var family = new System.Text.StringBuilder((int)length);
        if (GetPackageFamilyName(process, ref length, family) != 0) return (true, null, null);
        length = 0;
        rc = GetApplicationUserModelId(process, ref length, null);
        if (rc != 122 || length is 0 or > 256) return (true, family.ToString(), null);
        var appId = new System.Text.StringBuilder((int)length);
        return GetApplicationUserModelId(process, ref length, appId) == 0 ? (true, family.ToString(), appId.ToString()) : (true, family.ToString(), null);
    }

    internal static WindowEntry ValidateCurrent(WindowIdentity expected)
    {
        var current = Describe(new IntPtr(expected.Handle));
        if (current is null || current.Identity.ProcessId != expected.ProcessId || current.Identity.ProcessStartUtcTicks != expected.ProcessStartUtcTicks ||
            !StringComparer.OrdinalIgnoreCase.Equals(current.Identity.App.CanonicalId, expected.App.CanonicalId)) throw new InvalidOperationException("STALE_OR_REUSED_WINDOW_HANDLE");
        return current;
    }
    private static PhysicalRect GetRect(IntPtr hwnd) { if (!GetWindowRect(hwnd, out var r) || r.Right <= r.Left || r.Bottom <= r.Top) throw new InvalidOperationException("WINDOW_GEOMETRY_UNVERIFIABLE"); return new PhysicalRect(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top); }
    private static MonitorInfo GetMonitor(IntPtr monitor) { var info = new MonitorInfoNative { Size = Marshal.SizeOf<MonitorInfoNative>() }; if (!GetMonitorInfo(monitor, ref info) || GetDpiForMonitor(monitor, 0, out uint x, out uint y) != 0 || x is < 48 or > 960 || y is < 48 or > 960) throw new InvalidOperationException("MONITOR_GEOMETRY_UNVERIFIABLE"); return new MonitorInfo(info.Device, new PhysicalRect(info.Bounds.Left, info.Bounds.Top, info.Bounds.Right - info.Bounds.Left, info.Bounds.Bottom - info.Bounds.Top), x, y); }
    private static string GetTitle(IntPtr hwnd) { int n = Math.Min(GetWindowTextLength(hwnd), 1024); var b = new System.Text.StringBuilder(n + 1); GetWindowText(hwnd, b, b.Capacity); return b.ToString(); }

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr state);
    [StructLayout(LayoutKind.Sequential)] private struct NativeRect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct NativePoint { public int X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct MonitorInfoNative { public int Size; public NativeRect Bounds, Work; public uint Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device; }
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    private const uint GwOwner = 4;
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] private static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder info, int length, out int needed);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll")] private static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int informationClass, byte[] information, int length, out int returnLength);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetPackageFamilyName(IntPtr process, ref uint length, System.Text.StringBuilder? familyName);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, System.Text.StringBuilder? applicationUserModelId);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int max);
    [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out NativeRect rect);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out NativeRect rect);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hwnd, ref NativePoint point);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfoNative info);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out int value, int size);
    [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, int flags);
}
