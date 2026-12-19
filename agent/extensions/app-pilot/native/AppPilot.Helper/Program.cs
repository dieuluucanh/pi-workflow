using System.Diagnostics;

namespace AppPilot.Helper;

internal static class Program
{
    public static async Task<int> Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--input-guardian") return await InputGuardianHost.RunAsync();
        if (args.Length == 1 && args[0] == "--semantic-worker") return await SemanticWorkerHost.RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());
        if (args.Length == 1 && args[0] == "--reservation-watchdog") return await ReservationWatchdog.RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());
        if (args.Length == 1 && args[0] == "--guest-worker") return await GuestWorker.RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());
        if (args.Length != 0) return 2;
        using var process = Process.GetCurrentProcess();
        return await new WorkerDispatcher(process.Id, NativeWire.Decimal(process.StartTime.ToUniversalTime().Ticks),
            authorization => new WindowObservation(authorization),
            init => new PrivateGuardianBinding(init.Owner, init.Session, init.GuardianGeneration, init.GuardianTag,
                init.WorkerPid, init.WorkerStartUtcTicks, init.GuardianPid, init.GuardianStartUtcTicks),
            (verifier, wire, guardian) => AuthenticatedInputDispatcher.Dispatch(verifier, wire, (PrivateGuardianBinding)guardian))
            .RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());
    }
}
