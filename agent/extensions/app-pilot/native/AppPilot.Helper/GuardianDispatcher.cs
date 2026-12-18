namespace AppPilot.Helper;

internal interface IGuardianBackend : IDisposable
{
    GuardianControl Identity { get; }
    string Tag { get; }
    int HeldCount { get; }
    bool Certain { get; }
    Task WorkerDied { get; }
    Task EmergencyStop { get; }
    Task TakeoverOrContextLost { get; }
    bool IsOwnerAndWorkerCurrent();
    bool ArmSequence(long sequence, string action, string frameId, long grantSequence, string payloadDigest);
    bool ArmShield(string windowHandle, int processId, string processStartUtcTicks);
    void DisarmShield();
    void Cleanup();
    void StopOwnedWorker();
}

internal sealed class GuardianDispatcher(int guardianPid, string guardianStartUtcTicks, Func<GuardianControl, Task<IGuardianBackend>> start)
{
    private static readonly TimeSpan RequestDeadline = TimeSpan.FromSeconds(10);

    internal async Task<int> RunAsync(Stream input, Stream output)
    {
        IGuardianBackend? guardian = null;
        GuardianControl? hello = null;
        GuardianReply Reply(string status, string code) => new(NativeWire.Version, status, code, hello!.Owner, hello.Session, hello.Generation);
        Task Write(GuardianReply reply) => WriteReply(output, reply);
        try
        {
            byte[]? first = await ReadFrame(input);
            if (first is null) return 2;
            hello = GuardianControl.Parse(first);
            if (hello.Command != "arm") return 2;
            guardian = await start(hello);
            await Write(Reply("ready", "GUARDIAN_READY") with { Tag = guardian.Tag, GuardianPid = guardianPid, GuardianStartUtcTicks = guardianStartUtcTicks,
                OwnerStartUtcTicks = guardian.Identity.OwnerStartUtcTicks, WorkerStartUtcTicks = guardian.Identity.WorkerStartUtcTicks });
            while (true)
            {
                Task<byte[]?> ownerFrame = ReadFrame(input);
                Task completed = await Task.WhenAny(ownerFrame, guardian.WorkerDied, guardian.EmergencyStop, guardian.TakeoverOrContextLost);
                if (completed == guardian.EmergencyStop || completed == guardian.TakeoverOrContextLost)
                {
                    guardian.StopOwnedWorker(); guardian.Cleanup();
                    string prefix = completed == guardian.EmergencyStop ? "EMERGENCY_STOP_" : "USER_TAKEOVER_";
                    await Write(Reply("stopped", prefix + (guardian.Certain ? "CLEANUP_COMPLETE" : "INPUT_UNCERTAIN")) with { Held = guardian.HeldCount });
                    return guardian.Certain ? 0 : 4;
                }
                if (completed == guardian.WorkerDied)
                {
                    await Write(Reply("stopped", guardian.Certain ? "WORKER_DIED_CLEANUP_COMPLETE" : "WORKER_DIED_INPUT_UNCERTAIN") with { Held = guardian.HeldCount });
                    return guardian.Certain ? 0 : 4;
                }
                byte[]? body = await ownerFrame;
                if (body is null) { guardian.StopOwnedWorker(); guardian.Cleanup(); return guardian.Certain ? 0 : 4; }
                var command = GuardianControl.Parse(body);
                if (!command.Matches(guardian.Identity)) { guardian.StopOwnedWorker(); guardian.Cleanup(); return 3; }
                if (command.Command == "heartbeat")
                {
                    if (!guardian.IsOwnerAndWorkerCurrent()) { guardian.StopOwnedWorker(); guardian.Cleanup(); return 4; }
                    await Write(Reply("alive", "GUARDIAN_HEARTBEAT"));
                    continue;
                }
                if (command.Command == "shield-arm")
                {
                    bool armed = guardian.ArmShield(command.TargetWindowHandle!, command.TargetProcessId!.Value, command.TargetProcessStartUtcTicks!);
                    await Write(armed ? Reply("shielded", "SHIELD_ARMED") : Reply("error", "SHIELD_ARM_REJECTED"));
                    if (!armed) { guardian.StopOwnedWorker(); guardian.Cleanup(); return 4; }
                    continue;
                }
                if (command.Command == "shield-disarm")
                {
                    guardian.DisarmShield();
                    await Write(Reply("shielded", "SHIELD_DISARMED"));
                    continue;
                }
                if (command.Command == "arm-sequence")
                {
                    bool armed = guardian.ArmSequence(command.Sequence!.Value, command.Action!, command.FrameId!, command.GrantSequence!.Value, command.PayloadDigest!);
                    await Write(armed ? Reply("armed", "INPUT_ARMED") with { ConsumedSequence = command.Sequence, Action = command.Action, FrameId = command.FrameId, GrantSequence = command.GrantSequence, PayloadDigest = command.PayloadDigest }
                        : Reply("error", "ARM_REJECTED"));
                    if (!armed) { guardian.StopOwnedWorker(); guardian.Cleanup(); return 4; }
                    continue;
                }
                if (command.Command != "stop") { guardian.StopOwnedWorker(); guardian.Cleanup(); return 3; }
                // A stop ACK must not precede quiescence of the process that can deliver input.
                guardian.StopOwnedWorker();
                guardian.Cleanup();
                await Write(Reply("stopped", guardian.Certain ? "CLEANUP_COMPLETE" : "INPUT_STATE_UNCERTAIN") with { Held = guardian.HeldCount });
                return guardian.Certain ? 0 : 4;
            }
        }
        catch (Exception ex)
        {
            try { guardian?.StopOwnedWorker(); guardian?.Cleanup(); } catch { }
            // Do not turn a late control-port or cleanup failure into a startup or clean-stop ACK.
            if (hello is not null)
            {
                string code = guardian is not null ? "INPUT_CLEANUP_UNCERTAIN" : ex.Message switch
                {
                    _ when ex.Message.StartsWith("BASELINE_INPUT_CONFLICT", StringComparison.Ordinal) => "GUARDIAN_SETUP_" + ex.Message,
                    "DESKTOP_LEASE_HELD_BY_LIVE_OWNER" or "EMERGENCY_HOTKEY_REGISTRATION_FAILED" or
                    "GUARDIAN_INDICATOR_OR_HOTKEY_TIMEOUT" or "INPUT_DESKTOP_UNAVAILABLE" or
                    "SECURE_DESKTOP_OR_UNVERIFIABLE" or "SESSION_DISCONNECTED" => ex.Message,
                    _ when ex.Message.StartsWith("GUARDIAN_IDENTITY_", StringComparison.Ordinal) => ex.Message,
                    _ => SetupFailureCode(ex)
                };
                try { await Write(Reply("error", code)); } catch { }
            }
            return 4;
        }
        finally { guardian?.Dispose(); }
    }

    /// <summary>
    /// Bounded, content-free setup refusal. The leading token of a native refusal is kept when it
    /// is already a closed code (for example BASELINE_INPUT_CONFLICT with held key codes, or
    /// GUARDIAN_HOOK_START_FAILED); otherwise only the exception type and Win32 error number are
    /// reported. No path, window title, UI text or user data is copied.
    /// </summary>
    internal static string SetupFailureCode(Exception ex)
    {
        string head = ex.Message.Split(':', 2)[0];
        string token = head.Length is >= 3 and <= 48 && head[0] is >= 'A' and <= 'Z' && head.All(c => c is >= 'A' and <= 'Z' or >= '0' and <= '9' or '_')
            ? head
            : string.Concat(ex.GetType().Name.ToUpperInvariant().Select(c => c is >= 'A' and <= 'Z' or >= '0' and <= '9' or '_' ? c : '_'));
        string suffix = ex is System.ComponentModel.Win32Exception win32 ? $"_W32_{win32.NativeErrorCode}" : "";
        const string prefix = "GUARDIAN_SETUP_";
        int room = 64 - prefix.Length - suffix.Length;
        return prefix + (token.Length > room ? token[..room] : token) + suffix;
    }

    private static async Task<byte[]?> ReadFrame(Stream stream)
    {
        using var cts = new CancellationTokenSource(RequestDeadline);
        return await NativeWire.ReadFrame(stream, NativeWire.MaxGuardianFrame, cts.Token);
    }
    private static async Task WriteReply(Stream output, GuardianReply reply)
    {
        using var cts = new CancellationTokenSource(RequestDeadline);
        await NativeWire.WriteFrame(output, reply, NativeWire.MaxGuardianFrame, cts.Token);
    }
}
