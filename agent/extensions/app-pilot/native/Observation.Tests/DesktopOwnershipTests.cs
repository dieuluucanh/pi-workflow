using AppPilot.Helper;
using System.Diagnostics;

namespace AppPilot.Observation.Tests;

/// <summary>OS-backed ownership checks only. Invoked by the explicit native fixture harness, never extension import.</summary>
internal static class DesktopOwnershipTests
{
    internal static int RunContenderWorker()
    {
        try { using var lease = DesktopOwnershipLease.Acquire(); return 0; }
        catch (InvalidOperationException ex) when (ex.Message == "DESKTOP_LEASE_HELD_BY_LIVE_OWNER") { return 23; }
    }

    internal static int RunAbandonWorker()
    {
        _ = DesktopOwnershipLease.Acquire();
        Environment.FailFast("AppPilot abandoned desktop lease fixture");
        return 1;
    }

    internal static void Run()
    {
        if (!OperatingSystem.IsWindows()) { Console.WriteLine("SKIP: Windows desktop lease test"); return; }
        using (var first = DesktopOwnershipLease.Acquire())
        {
            using var contender = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--lease-contender") { UseShellExecute = false, RedirectStandardError = true, CreateNoWindow = true }) ?? throw new Exception("lease contender process failed to start");
            if (!contender.WaitForExit(5000)) { contender.Kill(entireProcessTree: false); throw new Exception("lease contender process timed out"); }
            if (contender.ExitCode != 23) throw new Exception("independent process did not report live desktop lease contention");
        }
        Console.WriteLine("PASS: OS named-mutex desktop lease rejects a competing owner without terminating or clearing it");
        using (var crashedOwner = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--lease-abandon-worker") { UseShellExecute = false, RedirectStandardError = true, CreateNoWindow = true }) ?? throw new Exception("abandoned lease worker failed to start"))
        {
            crashedOwner.WaitForExit(5000);
            if (!crashedOwner.HasExited) { crashedOwner.Kill(entireProcessTree: false); throw new Exception("abandoned lease worker did not terminate"); }
        }
        using var recovered = DesktopOwnershipLease.Acquire();
        Console.WriteLine("PASS: abandoned OS mutex ownership is recoverable after dead client; production guardian still requires a clean input baseline before READY");
    }
}
