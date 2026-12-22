using System.Security.Principal;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

namespace AppPilot.Helper;

/// <summary>Per-user/per-interactive-session OS mutex. A recovered abandoned lease is admitted only
/// after the guardian's independent zero-held-input baseline succeeds.</summary>
internal sealed class DesktopOwnershipLease : IDisposable
{
    private static readonly object LocalGate = new();
    private static readonly HashSet<string> LocalOwners = new(StringComparer.Ordinal);
    private readonly string _name;
    private readonly ManualResetEventSlim _acquired = new(false), _release = new(false);
    private readonly Thread _ownerThread;
    private Exception? _failure;
    private bool _disposed;
    private DesktopOwnershipLease(string name)
    {
        _name = name;
        _ownerThread = new Thread(HoldMutex) { IsBackground = true, Name = "AppPilot OS desktop lease" };
        _ownerThread.Start();
    }

    internal static DesktopOwnershipLease Acquire()
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("DESKTOP_LEASE_WINDOWS_REQUIRED");
        string sid = WindowsIdentity.GetCurrent().User?.Value ?? throw new InvalidOperationException("DESKTOP_LEASE_USER_UNVERIFIABLE");
        int session = System.Diagnostics.Process.GetCurrentProcess().SessionId;
        string material = $"{sid}|{session}";
        string name = "Local\\AppPilot.Desktop." + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(material)));
        lock (LocalGate)
            if (!LocalOwners.Add(name)) throw new InvalidOperationException("DESKTOP_LEASE_HELD_BY_LIVE_OWNER");
        var lease = new DesktopOwnershipLease(name);
        if (!lease._acquired.Wait(TimeSpan.FromSeconds(3))) { lease.Dispose(); throw new InvalidOperationException("DESKTOP_LEASE_ACQUIRE_TIMEOUT"); }
        if (lease._failure is not null) { var failure = lease._failure; lease.Dispose(); throw failure; }
        return lease;
    }

    private void HoldMutex()
    {
        using var mutex = new Mutex(false, _name);
        bool owned = false;
        try
        {
            try { owned = mutex.WaitOne(0); }
            catch (AbandonedMutexException) { owned = true; /* OS says previous owner died; caller still verifies clean input baseline. */ }
            if (!owned) _failure = new InvalidOperationException("DESKTOP_LEASE_HELD_BY_LIVE_OWNER");
            _acquired.Set();
            if (owned) _release.Wait();
        }
        catch (Exception ex) { _failure = ex; _acquired.Set(); }
        finally
        {
            if (owned) try { mutex.ReleaseMutex(); } catch { _failure ??= new InvalidOperationException("DESKTOP_LEASE_RELEASE_UNCERTAIN"); }
            lock (LocalGate) LocalOwners.Remove(_name);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _release.Set();
        if (Thread.CurrentThread != _ownerThread) _ownerThread.Join(TimeSpan.FromSeconds(3));
        _acquired.Dispose(); _release.Dispose();
    }
}

/// <summary>Visible, non-foreground tray indicator and global Ctrl+Alt+Pause stop binding.</summary>
internal sealed class GuardianDesktopUi : IDisposable
{
    internal const string BusyIndicatorText = "AppPilot foreground takeover active — real keyboard/mouse in use; Ctrl+Alt+Pause or /app-pilot stop";
    private NotifyIcon? _icon;
    private readonly Thread _thread;
    private readonly ManualResetEventSlim _ready = new(false);
    private readonly TaskCompletionSource _stop = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Exception? _failure;
    private uint _threadId;
    private const int HotkeyId = 0x4150;
    private sealed class HotkeyFilter(TaskCompletionSource stop, ApplicationContext context) : IMessageFilter
    {
        public bool PreFilterMessage(ref Message m)
        {
            if (m.Msg != 0x0312 || m.WParam.ToInt32() != HotkeyId) return false;
            stop.TrySetResult();
            context.ExitThread();
            return true;
        }
    }
    internal Task StopRequested => _stop.Task;

    private GuardianDesktopUi()
    {
        _thread = new Thread(Run) { IsBackground = true, Name = "AppPilot desktop safety controls" };
        _thread.SetApartmentState(ApartmentState.STA);
        _thread.Start();
        if (!_ready.Wait(TimeSpan.FromSeconds(3))) throw new InvalidOperationException("GUARDIAN_INDICATOR_OR_HOTKEY_TIMEOUT");
        if (_failure is not null) throw new InvalidOperationException(_failure.Message == "EMERGENCY_HOTKEY_REGISTRATION_FAILED" ? _failure.Message : "GUARDIAN_INDICATOR_OR_HOTKEY_SETUP_FAILED", _failure);
    }
    internal static GuardianDesktopUi Start() => new();

    private void Run()
    {
        _threadId = GetCurrentThreadId();
        ApplicationContext? context = null;
        try
        {
            _icon = new NotifyIcon { Text = "AppPilot owns desktop input â€” Ctrl+Alt+Pause to stop", Icon = System.Drawing.SystemIcons.Warning, Visible = true };
            // A tray icon is visible to the user but has no top-level window, does not steal focus,
            // and is not part of the authorized target-window capture.
            if (!RegisterHotKey(IntPtr.Zero, HotkeyId, 0x0001 | 0x0002, 0x13)) throw new InvalidOperationException("EMERGENCY_HOTKEY_REGISTRATION_FAILED");
            context = new ApplicationContext();
            Application.AddMessageFilter(new HotkeyFilter(_stop, context));
            _ready.Set();
            Application.Run(context);
        }
        catch (Exception ex) { _failure = ex; _ready.Set(); }
        finally
        {
            UnregisterHotKey(IntPtr.Zero, HotkeyId);
            try { _icon?.Dispose(); } catch { }
            context?.Dispose();
        }
    }

    // RegisterHotKey posts to this thread's queue. The message filter sees it without creating
    // a foreground window or exposing any agent-controlled surface.
    internal bool IsReady => _ready.IsSet && _failure is null;
    public void Dispose()
    {
        try { _icon?.Dispose(); } catch { }
        try { _stop.TrySetResult(); } catch { }
        if (_threadId != 0) PostThreadMessage(_threadId, 0x0012, IntPtr.Zero, IntPtr.Zero);
        if (_thread.IsAlive) _thread.Join(TimeSpan.FromSeconds(2));
        _ready.Dispose();
    }
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)] private static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hwnd, int id);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, IntPtr w, IntPtr l);
}
