using System.Security.Cryptography;
using System.Text.Json;

namespace AppPilot.Helper;

internal sealed class WorkerDispatcher(int workerPid, string workerStartUtcTicks,
    Func<IObservationAuthorization, IAuthenticatedObservationBackend> createObservation,
    Func<GrantInitialization, IWorkerGuardianBinding> bindGuardian,
    Func<AuthenticatedGrantVerifier, AuthenticatedGrantVerifier.GrantWire, IWorkerGuardianBinding, InputResult> dispatchInput)
{
    private static readonly HashSet<string> Operations = new(StringComparer.Ordinal)
        { "handshake", "status", "enumerate", "observe", "capture", "input", "launch", "grant-init", "grant-admission", "shutdown" };
    private AuthenticatedGrantVerifier? _verifier;
    private IWorkerGuardianBinding? _guardian;

    internal async Task<int> RunAsync(Stream input, Stream output)
    {
        string? owner = null, session = null;
        try
        {
            while (await NativeWire.ReadFrame(input, NativeWire.MaxRequest) is { } bytes)
            {
                var req = NativeWire.Read<WorkerRequest>(bytes);
                if (req.Id.Length is < 1 or > 64 || req.Id.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '_' or '-')) ||
                    !Operations.Contains(req.Operation) || req.SessionId.Length is < 1 or > 128 || !NativeWire.Hex(req.Owner, 64) ||
                    req.Payload.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Object)) return 4;

                WorkerResponse Reply(string status, string code, object? payload = null, AdmissionReceipt? admission = null) =>
                    new(NativeWire.Version, req.Id, status, code, req.Owner, req.SessionId, payload, admission);
                Task Send(WorkerResponse response) => NativeWire.WriteFrame(output, response, NativeWire.MaxResponse);
                AdmissionReceipt? NoSequence() => req.Operation == "grant-admission" ? new("unknown", "refused", null, null) : null;

                if (req.Version != NativeWire.Version)
                {
                    await Send(Reply("denied", "INCOMPATIBLE_PROTOCOL_VERSION", admission: NoSequence()));
                    return 2;
                }
                if (owner is null)
                {
                    if (req.Operation != "handshake" || req.HasPayload) return 2;
                    owner = req.Owner; session = req.SessionId;
                    await Send(Reply("ok", "HANDSHAKE_OK", new HelloPayload(workerStartUtcTicks)));
                    continue;
                }
                if (req.Owner != owner || req.SessionId != session)
                {
                    await Send(Reply("denied", "OWNER_SESSION_MISMATCH", admission: NoSequence()));
                    return 3;
                }
                var response = req.Operation switch
                {
                    "grant-init" => Initialize(req),
                    "grant-admission" => Admit(req),
                    "shutdown" when !req.HasPayload => Reply("ok", "SHUTDOWN"),
                    "status" when !req.HasPayload => Reply("ok", "ZERO_GRANT_SKELETON", new StatusPayload(0, [])),
                    "handshake" or "status" or "shutdown" => Reply("denied", "INVALID_CONTROL_REQUEST"),
                    _ => Reply("not-implemented", "OPERATION_NOT_IMPLEMENTED")
                };
                await Send(response);
                if (response.Code == "SHUTDOWN") return 0;
                if (response.Admission?.Outcome == "uncertain") return 4;
            }
            return 0;
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or ArgumentException)
        {
            // A broken/malformed stream cannot yield a trustworthy receipt. No raw diagnostics.
            return 4;
        }
        finally { _guardian?.Dispose(); _verifier?.Dispose(); }
    }

    private WorkerResponse Initialize(WorkerRequest req)
    {
        WorkerResponse Reply(string status, string code) => new(NativeWire.Version, req.Id, status, code, req.Owner, req.SessionId);
        if (_verifier is not null || !req.HasPayload) return Reply("denied", "GRANT_CHANNEL_UNAVAILABLE");
        try
        {
            var init = NativeWire.Read<GrantInitialization>(req.Payload);
            if (init.Version != NativeWire.Version || init.Owner != req.Owner || init.Session != req.SessionId ||
                init.WorkerPid != workerPid || init.WorkerStartUtcTicks != workerStartUtcTicks || init.Task.Length is < 1 or > 128 ||
                init.Attempt.Length is < 1 or > 128 || init.Environment.Length is < 1 or > 128 || init.Generation.Length is < 1 or > 128 ||
                !NativeWire.SafeSequence(init.GuardianGeneration) || !NativeWire.Hex(init.GuardianTag, 16) || init.GuardianTag == "0000000000000000" ||
                init.GuardianPid <= 0 || !NativeWire.Tick(init.GuardianStartUtcTicks, out _) || !NativeWire.Hex(init.Key, 64))
                return Reply("denied", "GRANT_INITIALIZATION_REJECTED");
            byte[] key = Convert.FromHexString(init.Key);
            try
            {
                var binding = new AuthenticatedGrantVerifier.GrantWire(2, init.Session, init.Task, init.Attempt, init.Environment, init.Generation,
                    init.WorkerPid, init.WorkerStartUtcTicks, "init", 1, "1", "provider", "model", "observe", "init", "00000000000000000000000000000000", 1, 1, 2);
                _verifier = new(key, binding);
                _guardian = bindGuardian(init);
            }
            catch { _verifier?.Dispose(); _verifier = null; throw; }
            finally { CryptographicOperations.ZeroMemory(key); }
            return Reply("ok", "GRANT_CHANNEL_READY");
        }
        catch { return Reply("denied", "GRANT_INITIALIZATION_REJECTED"); }
    }

    private WorkerResponse Admit(WorkerRequest req)
    {
        int? consumed = null;
        long? staged = null;
        string kind = "unknown";
        WorkerResponse Reply(string status, string code, string outcome, object? data = null, string? postcondition = null) =>
            new(NativeWire.Version, req.Id, status, code, req.Owner, req.SessionId, data, new(kind, outcome, consumed, staged, postcondition));
        if (_verifier is null || _guardian is null || !req.HasPayload) return Reply("denied", "GRANT_CHANNEL_UNAVAILABLE", "refused");

        GrantEnvelope envelope;
        try { envelope = NativeWire.Read<GrantEnvelope>(req.Payload); }
        catch (JsonException) { return Reply("denied", "INVALID_GRANT_ENVELOPE", "refused"); }
        var wire = envelope.Message;
        kind = wire.Purpose switch { "input" => "input", "discovery" or "observed-target" => "observation", _ => "unknown" };
        if (kind != "input" && envelope.GuardianArm is not null) return Reply("denied", "INVALID_GRANT_ENVELOPE", "refused");
        if (!_verifier.Accept(wire, envelope.Signature)) return Reply("denied", "AUTHENTICATED_GRANT_REJECTED", "refused");
        consumed = wire.Sequence;

        if (kind == "input")
        {
            string? action = PayloadOperation(wire.Payload);
            if (action is null || !GuardianControl.InputActions.Contains(action)) return Reply("denied", "INVALID_SIGNED_INPUT_PAYLOAD", "refused");
            if (GuardianControl.RequiresGuardianArm(action))
            {
                var arm = envelope.GuardianArm;
                if (arm is null || arm.GrantSequence != wire.Sequence || arm.FrameId != wire.FrameId || arm.PayloadDigest != wire.PayloadDigest || arm.Action != action ||
                    !NativeWire.SafeSequence(arm.Generation) || !NativeWire.SafeSequence(arm.Sequence) ||
                    !_guardian.Stage(req.Owner, req.SessionId, arm.Generation, arm.Sequence, arm.GrantSequence, arm.Action, arm.FrameId, arm.PayloadDigest, arm.Tag))
                    return Reply("denied", "GUARDIAN_ARM_REJECTED", "refused");
                staged = arm.Sequence;
            }
            else if (envelope.GuardianArm is not null) return Reply("denied", "INVALID_GRANT_ENVELOPE", "refused");
            try
            {
                var result = dispatchInput(_verifier, wire, _guardian);
                return result.Delivery switch
                {
                    InputDelivery.Delivered => Reply("ok", result.Code, "delivered", null, result.Postcondition.ToString().ToLowerInvariant()),
                    InputDelivery.NoInput => Reply("ok", result.Code, "no-input"),
                    InputDelivery.NotDelivered => Reply("denied", result.Code, "refused"),
                    _ => Reply("error", result.Code, "uncertain")
                };
            }
            catch { return Reply("error", "INPUT_DELIVERY_OR_CLEANUP_UNCERTAIN", "uncertain"); }
        }
        try
        {
            var result = new AuthenticatedObservationDispatcher(createObservation(new AuthenticatedObservationAuthorization(_verifier))).Dispatch(_verifier, wire);
            if (result is WireProbe probe) return Reply("ok", "NATIVE_INPUT_FRAME_READY", "observed", probe);
            if (result is WireDiscovery discovery)
            {
                if (discovery.Observation.Truncated) return Reply("denied", "NATIVE_SNAPSHOT_TRUNCATED", "truncated", discovery);
                if (discovery.Target is null) return Reply("denied", "NATIVE_OBSERVATION_BLOCKED", "refused");
                return Reply("ok", "NATIVE_OBSERVATION_COMPLETED", "observed", discovery);
            }
            return Reply("ok", "NATIVE_OBSERVATION_COMPLETED", "observed", WireCapture.From((CapturedFrame)result));
        }
        catch (InvalidOperationException ex) when (BoundedObservationCause(ex.Message) is { } cause)
        {
            return Reply("denied", cause, "refused");
        }
        catch { return Reply("denied", "NATIVE_OBSERVATION_BLOCKED", "refused"); }
    }

    private static string? PayloadOperation(string payload)
    {
        try
        {
            using var doc = JsonDocument.Parse(payload);
            return doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("operation", out var operation) &&
                operation.ValueKind == JsonValueKind.String ? operation.GetString() : null;
        }
        catch (JsonException) { return null; }
    }

    /// <summary>Preserve only content-free bounded causes from the native dispatcher; never raw paths or UI text.</summary>
    private static string? BoundedObservationCause(string message) => message switch
    {
        "APPROVED_TARGET_WINDOW_NOT_FOUND" or "AMBIGUOUS_APPROVED_TARGET_WINDOW" or "APPROVED_TARGET_IDENTITY_MISMATCH" or
        "APPROVED_PROCESS_LIFETIME_INVALID" or "APPROVED_WINDOW_ENUMERATION_UNVERIFIABLE_OR_AMBIGUOUS" or "APPROVED_TARGET_SET_CHANGED" or
        "STALE_OR_REUSED_WINDOW_HANDLE" or "UNAPPROVED_MODAL_OR_WINDOW" or "NO_LIVE_OBSERVATION_GRANT" or
        "PROBE_CANNOT_AUTHORIZE_CAPTURE" or "OBSERVED_TARGET_MOVED_OR_REUSED" or "FRAME_CHANGED_DURING_OBSERVATION" or
        "OBSERVED_FRAME_CONTEXT_UNVERIFIABLE" or "INPUT_FRAME_STATE_LIMIT" or "OBSERVED_FRAME_STATE_LIMIT" or
        "NATIVE_AUTHORIZATION_EXPIRED_DURING_OBSERVATION" or "OBSERVATION_PURPOSE_NOT_SUPPORTED" => message,
        _ => null
    };
}
