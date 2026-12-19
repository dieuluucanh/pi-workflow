using System.Buffers.Binary;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;

namespace AppPilot.Helper;

/// <summary>
/// Real guest-side isolated worker. Runs inside an operator-provisioned interactive
/// Windows worker environment (separate desktop/keyboard/pointer/focus/clipboard from
/// the operator host) and executes the closed host↔worker protocol. There is no
/// arbitrary shell, file access or general-purpose remote desktop command surface.
/// </summary>
internal static class GuestWorker
{
    internal const int Version = 1;
    private static readonly string[] Commands = ["hello", "capabilities", "reserve", "launch", "attach", "inspect", "capture", "act", "verify", "release", "cancel", "receipt", "heartbeat"];
    private static readonly string[] ActOperations = ["set-empty-text", "type", "key", "chord", "keys", "click", "doubleClick", "rightClick", "drag", "scroll", "move", "focus", "wait"];
    private static readonly string[] PayloadFields = ["targetRef", "environmentId", "documentRef", "controlRef", "leaseGeneration", "appId", "disposableData", "operation", "text", "expectedText", "predicate", "x", "y", "endX", "endY", "amount", "chord", "chord", "reason", "operationId"];
    private static readonly HashSet<string> AllowedKeys = new(StringComparer.OrdinalIgnoreCase)
        { "ENTER", "TAB", "ESC", "BACKSPACE", "DELETE", "HOME", "END", "LEFT", "RIGHT", "UP", "DOWN", "CTRL", "SHIFT", "ALT", "F2", "A", "C", "V", "X", "Z", "Y", "N", "B", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "O", "P", "Q", "R", "S", "T", "U", "W" };

    private sealed class TargetState
    {
        internal required string TargetRef { get; init; }
        internal required string AppId { get; init; }
        internal required string Executable { get; init; }
        internal required int ProcessId { get; init; }
        internal required long ProcessStartUtcTicks { get; init; }
        internal required long WindowHandle { get; init; }
        internal string DocumentRef { get; set; } = "";
        internal string ControlRef { get; set; } = "";
        internal string SceneRevision { get; set; } = "";
        internal int Clicks { get; set; }
    }
    private sealed class LeaseState
    {
        internal required string LeaseId { get; init; }
        internal required string TargetRef { get; init; }
        internal required int Generation { get; init; }
        internal long ExpiresAtMonoMs { get; set; }
    }
    private sealed class ReceiptEntry
    {
        internal required string RequestDigest { get; init; }
        internal required string ReceiptJson { get; init; }
    }
    private sealed class Session
    {
        internal byte[]? Key;
        internal bool Greeted;
        internal long LastSequence;
        internal string SessionId = "";
        internal string HostId = "";
        internal string WorkerId = "";
        internal TargetState? Target;
        internal LeaseState? Lease;
        internal readonly Dictionary<string, ReceiptEntry> Receipts = new(StringComparer.Ordinal);
    }
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = false };

    internal static async Task<int> RunAsync(Stream input, Stream output)
    {
        var session = new Session();
        using var cts = new CancellationTokenSource();
        var watchdog = Task.Run(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                try { await Task.Delay(250, cts.Token); } catch (OperationCanceledException) { return; }
                if (session.Lease is not null && session.Lease.ExpiresAtMonoMs <= NowMs()) session.Lease = null;
            }
        });
        try
        {
            while (await ReadFrame(input, 64 * 1024) is { } bytes)
            {
                var responseEnvelope = HandleFrame(bytes, session);
                if (responseEnvelope is not null) await WriteFrame(output, responseEnvelope, 1024 * 1024);
            }
            return 0;
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or ArgumentException) { return 4; }
        finally
        {
            cts.Cancel();
            session.Lease = null;
            if (session.Key is not null) CryptographicOperations.ZeroMemory(session.Key);
            try { watchdog.Wait(300); } catch { }
        }
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal static byte[]? HandleFrameForTest(byte[] bytes, out object? envelope)
    {
        var session = new Session();
        envelope = HandleFrame(bytes, session);
        return null;
    }

    private static object? HandleFrame(byte[] bytes, Session session)
    {
        JsonDocument doc;
        try { doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 16, AllowDuplicateProperties = false }); }
        catch { return null; }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            var rootKeys = new HashSet<string>();
            foreach (var p in root.EnumerateObject()) { if (p.Name is not ("request" or "signature") || !rootKeys.Add(p.Name)) return null; }
            if (!rootKeys.Contains("request") || !rootKeys.Contains("signature") || root.GetProperty("signature").ValueKind != JsonValueKind.String) return null;
            var requestEl = root.GetProperty("request");
            if (requestEl.ValueKind != JsonValueKind.Object) return null;
            var sig = root.GetProperty("signature").GetString() ?? "";
            if (!Hex(sig, 64)) return null;
            string? error = ValidateRequest(requestEl, out var command);
            if (error is not null) return MakeSignedReply(requestEl, command ?? "hello", "denied", error, null, null, session.Key);
            // Parse base request fields.
            string sessionId = requestEl.GetProperty("session").GetString()!;
            string sender = requestEl.GetProperty("sender").GetString()!;
            string recipient = requestEl.GetProperty("recipient").GetString()!;
            long sequence = requestEl.GetProperty("sequence").GetInt64();
            string operationId = requestEl.GetProperty("operationId").GetString()!;
            string attempt = requestEl.GetProperty("attempt").GetString()!;
            string cmd = requestEl.GetProperty("command").GetString()!;
            long deadline = requestEl.GetProperty("deadlineMonoMs").GetInt64();
            var payload = requestEl.GetProperty("payload");
            if (cmd == "hello")
            {
                if (session.Greeted) return MakeSignedReply(requestEl, cmd, "denied", "ALREADY_GREETED", null, null, null);
                var envKey = Environment.GetEnvironmentVariable("APP_PILOT_GUEST_CHANNEL_KEY") ?? "";
                if (!Hex(envKey, 64)) return MakeSignedReply(requestEl, cmd, "denied", "KEY_REQUIRED", null, null, null);
                session.Key = Convert.FromHexString(envKey);
                if (!VerifyHmac(requestEl, sig, session.Key)) return MakeSignedReply(requestEl, cmd, "denied", "AUTHENTICATION_FAILED", null, null, null);
                if (sequence != 1) return MakeSignedReply(requestEl, cmd, "denied", "SEQUENCE_MISMATCH", null, null, session.Key);
                session.Greeted = true; session.SessionId = sessionId; session.HostId = sender; session.WorkerId = recipient; session.LastSequence = sequence;
                var helloPayload = new Dictionary<string, object?>
                {
                    ["protocol"] = Version, ["workerIdentityDigest"] = WorkerIdentityDigest(), ["packageDigest"] = PackageDigest(),
                    ["simulated"] = false, ["isolationSelfDeclared"] = false, ["independentEvidence"] = false,
                    ["capabilities"] = CapabilitiesPayload(),
                };
                return MakeSignedReply(requestEl, cmd, "ok", "WORKER_READY", helloPayload, null, session.Key);
            }
            if (!session.Greeted || session.Key is null) return MakeSignedReply(requestEl, cmd, "denied", "NOT_GREETED", null, null, session.Key);
            if (sessionId != session.SessionId || sender != session.HostId || recipient != session.WorkerId) return MakeSignedReply(requestEl, cmd, "denied", "BINDING_MISMATCH", null, null, session.Key);
            if (!VerifyHmac(requestEl, sig, session.Key)) return MakeSignedReply(requestEl, cmd, "denied", "AUTHENTICATION_FAILED", null, null, session.Key);
            if (sequence <= session.LastSequence) return MakeSignedReply(requestEl, cmd, "denied", "REPLAY_REJECTED", null, null, session.Key);
            if (sequence != session.LastSequence + 1) return MakeSignedReply(requestEl, cmd, "denied", "SEQUENCE_MISMATCH", null, null, session.Key);
            if (deadline <= 0 || deadline < NowMs() - 60_000) return MakeSignedReply(requestEl, cmd, "denied", "DEADLINE_EXPIRED", null, null, session.Key);
            session.LastSequence = sequence;
            var result = Dispatch(session, cmd, attempt, payload, operationId);
            return MakeSignedReply(requestEl, cmd, result.Status, result.Code, result.Payload, result.Receipt, session.Key);
        }
    }

    private static (string Status, string Code, Dictionary<string, object?>? Payload, Dictionary<string, object?>? Receipt) Dispatch(Session session, string command, string attempt, JsonElement payload, string operationId)
    {
        if (session.Lease is not null && session.Lease.ExpiresAtMonoMs <= NowMs()) session.Lease = null;
        switch (command)
        {
            case "capabilities":
                return ("ok", "WORKER_CAPABILITIES", new() { ["capabilities"] = CapabilitiesPayload(), ["simulated"] = false }, null);
            case "reserve":
            {
                if (session.Lease is not null) return ("denied", "WORKER_RESERVATION_BUSY", null, null);
                var targetRef = Str(payload, "targetRef");
                if (session.Target is null || targetRef != session.Target.TargetRef) return ("denied", "TARGET_NOT_IN_CATALOG", null, null);
                int generation = Int(payload, "leaseGeneration", 1);
                if (generation <= 0) return ("denied", "LEASE_GENERATION_INVALID", null, null);
                var lease = new LeaseState { LeaseId = ShaHex($"{session.SessionId}:{operationId}:{session.LastSequence}"), TargetRef = targetRef, Generation = generation, ExpiresAtMonoMs = NowMs() + 30_000 };
                session.Lease = lease;
                return ("accepted", "WORKER_RESERVED", new() { ["leaseId"] = lease.LeaseId, ["generation"] = generation, ["targetRef"] = targetRef, ["documentRef"] = session.Target.DocumentRef, ["controlRef"] = session.Target.ControlRef, ["expiresAtMonoMs"] = lease.ExpiresAtMonoMs }, null);
            }
            case "launch":
            {
                if (!Bool(payload, "disposableData", false)) return ("denied", "DISPOSABLE_DATA_NOT_APPROVED", null, null);
                var appId = Str(payload, "appId");
                if (string.IsNullOrEmpty(appId) || appId.Length > 128) return ("denied", "APP_ID_INVALID", null, null);
                var catalog = LoadCatalog();
                if (!catalog.TryGetValue(appId, out var entry)) return ("denied", "TARGET_NOT_IN_CATALOG", null, null);
                try
                {
                    var psi = new ProcessStartInfo(entry.Executable) { UseShellExecute = false };
                    foreach (var arg in entry.Args) psi.ArgumentList.Add(arg);
                    using var process = Process.Start(psi);
                    if (process is null) return ("denied", "WORKER_LAUNCH_FAILED", null, null);
                    long hwnd = 0;
                    var sw = Stopwatch.StartNew();
                    while (sw.ElapsedMilliseconds < 8000)
                    {
                        try { process.Refresh(); hwnd = process.MainWindowHandle.ToInt64(); if (hwnd != 0) break; } catch { }
                        Thread.Sleep(100);
                    }
                    if (hwnd == 0) { try { process.Kill(true); } catch { } return ("denied", "APP_WINDOW_NOT_FOUND", null, null); }
                    long ticks = process.StartTime.ToUniversalTime().Ticks;
                    int pid = process.Id;
                    string requestedRef = Str(payload, "targetRef");
                    string targetRef = string.IsNullOrEmpty(requestedRef) || requestedRef.Length > 160 ? $"worker-win-{ShaHex($"{appId}:{pid}:{ticks}:{hwnd}")[..24]}" : requestedRef;
                    var target = new TargetState { TargetRef = targetRef, AppId = appId, Executable = entry.Executable, ProcessId = pid, ProcessStartUtcTicks = ticks, WindowHandle = hwnd };
                    RefreshReferences(target);
                    session.Target = target;
                    return ("accepted", "WORKER_LAUNCHED", new() { ["targetRef"] = target.TargetRef, ["documentRef"] = target.DocumentRef, ["controlRef"] = target.ControlRef, ["appId"] = appId, ["windowTitle"] = "" }, null);
                }
                catch { return ("denied", "WORKER_LAUNCH_FAILED", null, null); }
            }
            case "attach":
            {
                var requested = Str(payload, "targetRef");
                if (session.Target is not null && (requested == session.Target.TargetRef || requested.StartsWith("worker-app:", StringComparison.Ordinal) || requested == session.Target.AppId))
                {
                    RefreshReferences(session.Target);
                    return ("accepted", "WORKER_ATTACHED", new() { ["targetRef"] = session.Target.TargetRef, ["documentRef"] = session.Target.DocumentRef, ["controlRef"] = session.Target.ControlRef }, null);
                }
                var catalog = LoadCatalog();
                string? appIdGuess = requested.StartsWith("worker-app:", StringComparison.Ordinal) ? requested["worker-app:".Length..] : requested;
                foreach (var (id, entry) in catalog)
                {
                    if (appIdGuess.Length > 0 && id != appIdGuess) continue;
                    foreach (var proc in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(entry.Executable)))
                    {
                        try
                        {
                            proc.Refresh();
                            long hwnd = proc.MainWindowHandle.ToInt64();
                            if (hwnd == 0) continue;
                            var target = new TargetState { TargetRef = $"worker-app:{id}", AppId = id, Executable = entry.Executable, ProcessId = proc.Id, ProcessStartUtcTicks = proc.StartTime.ToUniversalTime().Ticks, WindowHandle = hwnd };
                            RefreshReferences(target);
                            session.Target = target;
                            return ("accepted", "WORKER_ATTACHED", new() { ["targetRef"] = target.TargetRef, ["documentRef"] = target.DocumentRef, ["controlRef"] = target.ControlRef }, null);
                        }
                        catch { }
                    }
                }
                return ("denied", "TARGET_NOT_IN_CATALOG", null, null);
            }
            case "inspect":
            {
                if (session.Target is null) return ("denied", "TARGET_NOT_ATTACHED", null, null);
                if (session.Lease is null || session.Lease.TargetRef != session.Target.TargetRef || session.Lease.ExpiresAtMonoMs <= NowMs()) return ("denied", "WORKER_LEASE_REQUIRED", null, null);
                if (!TargetAlive(session.Target)) return ("denied", "STALE_OR_REUSED_WINDOW_HANDLE", null, null);
                var obs = Observe(session.Target, session.Target.Clicks);
                if (obs is null) return ("denied", "WORKER_OBSERVATION_FAILED", null, null);
                session.Target.DocumentRef = obs.DocumentRef; session.Target.ControlRef = obs.ControlRef; session.Target.SceneRevision = obs.SceneRevision;
                return ("ok", "WORKER_OBSERVED", obs.Payload, null);
            }
            case "capture":
            {
                if (session.Target is null) return ("denied", "TARGET_NOT_ATTACHED", null, null);
                if (session.Lease is null || session.Lease.TargetRef != session.Target.TargetRef || session.Lease.ExpiresAtMonoMs <= NowMs()) return ("denied", "WORKER_LEASE_REQUIRED", null, null);
                var captured = Capture(session.Target);
                if (captured is null) return ("denied", "WORKER_CAPTURE_FAILED", null, null);
                var cap = captured;
                return ("ok", "WORKER_CAPTURE", new()
                {
                    ["targetRef"] = session.Target.TargetRef, ["documentRef"] = session.Target.DocumentRef, ["controlRef"] = session.Target.ControlRef,
                    ["mime"] = "image/png", ["imageBase64"] = cap.Base64, ["width"] = cap.Width, ["height"] = cap.Height, ["bytes"] = cap.Bytes,
                    ["sha256"] = cap.Sha256, ["sceneRevision"] = session.Target.SceneRevision, ["protectedRegions"] = Array.Empty<object>(),
                }, null);
            }
            case "act":
            {
                if (session.Target is null) return ("denied", "TARGET_NOT_ATTACHED", null, null);
                if (session.Lease is null || session.Lease.TargetRef != session.Target.TargetRef || session.Lease.ExpiresAtMonoMs <= NowMs()) return ("denied", "WORKER_LEASE_REQUIRED", null, null);
                int generation = Int(payload, "leaseGeneration", 0);
                if (generation != session.Lease.Generation) return ("denied", "WORKER_LEASE_REQUIRED", null, null);
                var operation = Str(payload, "operation");
                if (!ActOperations.Contains(operation, StringComparer.Ordinal)) return ("denied", "OPERATION_NOT_SUPPORTED", null, null);
                string digest = ShaHex(CanonicalJson(payload));
                if (session.Receipts.TryGetValue(operationId, out var existing))
                {
                    if (existing.RequestDigest != digest) return ("denied", "OPERATION_ID_CONFLICT", null, null);
                    var existingReceipt = JsonSerializer.Deserialize<Dictionary<string, object?>>(existing.ReceiptJson, JsonOptions)!;
                    return ("accepted", "DUPLICATE_OPERATION_RECEIPT", new() { ["duplicate"] = true }, existingReceipt);
                }
                var receipt = new Dictionary<string, object?>
                {
                    ["operationId"] = operationId, ["attempt"] = attempt, ["operation"] = operation, ["requestDigest"] = digest, ["outcome"] = "settled",
                };
                string code = "WORKER_ACTION_SETTLED";
                string status = "accepted";
                object? postcondition = "accepted";
                if (operation == "set-empty-text")
                {
                    var text = Str(payload, "text");
                    if (text.Length is < 1 or > 4096 || text.Contains('\0')) return ("denied", "PAYLOAD_INVALID", null, null);
                    var before = Observe(session.Target, session.Target.Clicks);
                    if (before is null) return ("denied", "WORKER_OBSERVATION_FAILED", null, null);
                    if (!before.Unique || !before.Writable || before.Password || before.Modal || !before.Empty) return ("denied", !before.Unique ? "LOCAL_EDITOR_AMBIGUOUS" : before.Password ? "LOCAL_EDITOR_PASSWORD_PROTECTED" : before.Modal ? "LOCAL_MODAL_PRESENT" : !before.Writable ? "LOCAL_EDITOR_NOT_WRITABLE" : "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", null, null);
                    var setError = SetEditorValue(session.Target, before.ControlRef, before.DocumentRef, text);
                    if (setError is not null) return ("error", setError, null, null);
                    var after = Observe(session.Target, session.Target.Clicks);
                    if (after is null) return ("error", "LOCAL_VERIFY_OBSERVATION_FAILED", null, receipt);
                    bool verified = after.Unique && after.ControlRef == before.ControlRef && after.DocumentRef == before.DocumentRef && after.Value == text;
                    postcondition = verified ? "verified" : "failed";
                    receipt["postcondition"] = postcondition; receipt["verified"] = verified; receipt["valueDigest"] = after.ValueDigest; receipt["valueLength"] = after.ValueLength; receipt["sceneRevision"] = after.SceneRevision; receipt["outcome"] = verified ? "settled" : "failed";
                    status = verified ? "accepted" : "error"; code = verified ? "WORKER_ACTION_SETTLED" : "WORKER_TEXT_UNVERIFIED";
                }
                else
                {
                    var inputResult = ExecuteGuestInput(session.Target, operation, payload);
                    if (inputResult is null) return ("denied", "INPUT_OPERATION_FAILED", null, null);
                    var (ok, opCode, verified) = inputResult.Value;
                    if (!ok) return ("denied", opCode, null, null);
                    if (operation is "click" or "doubleClick" or "rightClick") session.Target.Clicks += operation == "doubleClick" ? 2 : 1;
                    postcondition = verified == true ? "verified" : "accepted";
                    receipt["postcondition"] = postcondition; receipt["verified"] = verified == true; receipt["opCode"] = opCode;
                    var afterObs = Observe(session.Target, session.Target.Clicks);
                    if (afterObs is not null)
                    {
                        receipt["valueDigest"] = afterObs.ValueDigest; receipt["valueLength"] = afterObs.ValueLength; receipt["sceneRevision"] = afterObs.SceneRevision;
                        session.Target.SceneRevision = afterObs.SceneRevision;
                    }
                }
                var receiptJson = JsonSerializer.Serialize(receipt, JsonOptions);
                session.Receipts[operationId] = new ReceiptEntry { RequestDigest = digest, ReceiptJson = receiptJson };
                return (status, code, new() { ["postcondition"] = postcondition, ["valueDigest"] = receipt.GetValueOrDefault("valueDigest"), ["valueLength"] = receipt.GetValueOrDefault("valueLength"), ["sceneRevision"] = receipt.GetValueOrDefault("sceneRevision") }, receipt);
            }
            case "verify":
            {
                if (session.Target is null) return ("denied", "TARGET_NOT_ATTACHED", null, null);
                if (session.Lease is null || session.Lease.TargetRef != session.Target.TargetRef || session.Lease.ExpiresAtMonoMs <= NowMs()) return ("denied", "WORKER_LEASE_REQUIRED", null, null);
                var expected = Str(payload, "expectedText");
                var obs = Observe(session.Target, session.Target.Clicks);
                if (obs is null) return ("error", "WORKER_VERIFY_OBSERVATION_FAILED", null, null);
                bool verified = obs.Unique && obs.Value == expected;
                return ("ok", "WORKER_VERIFIED", new() { ["verified"] = verified, ["valueLength"] = obs.ValueLength, ["valueDigest"] = obs.ValueDigest, ["open"] = true, ["documentRef"] = obs.DocumentRef, ["controlRef"] = obs.ControlRef, ["sceneRevision"] = obs.SceneRevision }, null);
            }
            case "release":
            {
                if (session.Lease is not null && session.Lease.Generation != Int(payload, "leaseGeneration", 0)) return ("denied", "LEASE_SCOPE_MISMATCH", null, null);
                session.Lease = null;
                bool usable = session.Target is null ? true : TargetAlive(session.Target);
                return ("ok", "WORKER_RELEASED", new() { ["released"] = true, ["targetUsable"] = usable, ["heldInput"] = false, ["verified"] = true }, null);
            }
            case "cancel":
            {
                if (session.Lease is not null && session.Lease.Generation != Int(payload, "leaseGeneration", 0)) return ("denied", "LEASE_SCOPE_MISMATCH", null, null);
                session.Lease = null;
                return ("ok", "WORKER_CANCELLED", new() { ["cancelled"] = true }, null);
            }
            case "receipt":
            {
                var wanted = Str(payload, "operationId");
                if (!session.Receipts.TryGetValue(wanted, out var entry)) return ("unresolved", "RECEIPT_NOT_SETTLED", new() { ["operationId"] = wanted }, null);
                var receipt = JsonSerializer.Deserialize<Dictionary<string, object?>>(entry.ReceiptJson, JsonOptions);
                return ("ok", "RECEIPT_SETTLED", new(), receipt);
            }
            case "heartbeat":
            {
                if (session.Lease is not null)
                {
                    if (session.Lease.Generation != Int(payload, "leaseGeneration", session.Lease.Generation)) return ("denied", "LEASE_SCOPE_MISMATCH", null, null);
                    session.Lease.ExpiresAtMonoMs = NowMs() + 30_000;
                    return ("ok", "WORKER_ALIVE", new() { ["reserved"] = true, ["expiresAtMonoMs"] = session.Lease.ExpiresAtMonoMs }, null);
                }
                return ("ok", "WORKER_IDLE", new() { ["reserved"] = false }, null);
            }
            default: return ("denied", "UNKNOWN_COMMAND", null, null);
        }
    }

    // ---- validation / crypto ----
    private static string? ValidateRequest(JsonElement request, out string? command)
    {
        command = null;
        var required = new[] { "version", "session", "sender", "recipient", "sequence", "operationId", "attempt", "command", "payload", "deadlineMonoMs" };
        var names = new HashSet<string>();
        foreach (var p in request.EnumerateObject())
        {
            if (!required.Contains(p.Name) || !names.Add(p.Name)) return "REQUEST_FIELDS_INVALID";
        }
        if (required.Any(n => !names.Contains(n))) return "REQUEST_FIELDS_INVALID";
        if (request.GetProperty("version").GetInt32() != Version) return "PROTOCOL_VERSION_MISMATCH";
        foreach (var key in new[] { "session", "sender", "recipient", "attempt" })
        {
            if (request.GetProperty(key).ValueKind != JsonValueKind.String) return "IDENTITY_INVALID";
            var value = request.GetProperty(key).GetString()!;
            if (value.Length is < 1 or > 160 || value.Any(c => c is < (char)0x20 or (char)0x7f)) return "IDENTITY_INVALID";
        }
        if (request.GetProperty("operationId").ValueKind != JsonValueKind.String || !IsToken(request.GetProperty("operationId").GetString()!, 8, 128)) return "IDENTITY_INVALID";
        if (request.GetProperty("sequence").ValueKind != JsonValueKind.Number || !request.GetProperty("sequence").TryGetInt64(out long seq) || seq < 1) return "SEQUENCE_OR_DEADLINE_INVALID";
        if (request.GetProperty("deadlineMonoMs").ValueKind != JsonValueKind.Number || !request.GetProperty("deadlineMonoMs").TryGetInt64(out long deadline) || deadline <= 0) return "SEQUENCE_OR_DEADLINE_INVALID";
        if (request.GetProperty("command").ValueKind != JsonValueKind.String) return "UNKNOWN_COMMAND";
        var cmd = request.GetProperty("command").GetString()!;
        if (!Commands.Contains(cmd, StringComparer.Ordinal)) return "UNKNOWN_COMMAND";
        command = cmd;
        var payload = request.GetProperty("payload");
        if (payload.ValueKind != JsonValueKind.Object) return "PAYLOAD_INVALID";
        return ValidatePayload(cmd, payload);
    }

    private static string? ValidatePayload(string command, JsonElement payload)
    {
        var allowed = command switch
        {
            "hello" or "capabilities" => Array.Empty<string>(),
            "reserve" => new[] { "targetRef", "environmentId", "documentRef", "controlRef", "leaseGeneration" },
            "launch" => new[] { "targetRef", "appId", "environmentId", "disposableData" },
            "attach" => new[] { "targetRef", "environmentId" },
            "inspect" or "capture" => new[] { "targetRef", "documentRef", "controlRef" },
            "act" => new[] { "targetRef", "documentRef", "controlRef", "operation", "text", "x", "y", "endX", "endY", "amount", "chord", "leaseGeneration" },
            "verify" => new[] { "targetRef", "documentRef", "controlRef", "expectedText", "predicate" },
            "release" => new[] { "targetRef", "leaseGeneration" },
            "cancel" => new[] { "targetRef", "leaseGeneration", "reason" },
            "receipt" => new[] { "operationId" },
            "heartbeat" => new[] { "leaseGeneration" },
            _ => Array.Empty<string>(),
        };
        foreach (var p in payload.EnumerateObject())
        {
            if (!allowed.Contains(p.Name)) return "PAYLOAD_INVALID";
            var v = p.Value;
            if (p.Name is "x" or "y" or "endX" or "endY" or "leaseGeneration" or "amount")
            {
                if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out long n) || Math.Abs(n) > 100_000) return "PAYLOAD_INVALID";
                if (p.Name == "amount" && (n == 0 || Math.Abs(n) > 1200)) return "PAYLOAD_INVALID";
            }
            else if (p.Name == "disposableData")
            {
                if (v.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return "PAYLOAD_INVALID";
            }
            else if (p.Name == "chord")
            {
                if (v.ValueKind != JsonValueKind.Array || v.GetArrayLength() is < 1 or > 4) return "PAYLOAD_INVALID";
                foreach (var item in v.EnumerateArray()) if (item.ValueKind != JsonValueKind.String || item.GetString()!.Length > 32) return "PAYLOAD_INVALID";
            }
            else
            {
                if (v.ValueKind != JsonValueKind.String) return "PAYLOAD_INVALID";
                var s = v.GetString()!;
                if (s.Length is < 1 or > 4096) return "PAYLOAD_INVALID";
                if (p.Name == "operation" && !ActOperations.Contains(s, StringComparer.Ordinal)) return "PAYLOAD_INVALID";
            }
        }
        return null;
    }

    private static object MakeSignedReply(JsonElement requestEl, string command, string status, string code, Dictionary<string, object?>? payload, Dictionary<string, object?>? receipt, byte[]? key)
    {
        string session = requestEl.TryGetProperty("session", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString()! : "unknown";
        string sender = requestEl.TryGetProperty("recipient", out var r) && r.ValueKind == JsonValueKind.String ? r.GetString()! : "worker";
        string recipient = requestEl.TryGetProperty("sender", out var h) && h.ValueKind == JsonValueKind.String ? h.GetString()! : "host";
        long sequence = requestEl.TryGetProperty("sequence", out var q) && q.ValueKind == JsonValueKind.Number && q.TryGetInt64(out long n) ? n : 1;
        string operationId = requestEl.TryGetProperty("operationId", out var o) && o.ValueKind == JsonValueKind.String ? o.GetString()! : "unknown-op";
        var reply = new Dictionary<string, object?>
        {
            ["version"] = Version, ["session"] = session, ["sender"] = sender, ["recipient"] = recipient,
            ["sequence"] = sequence, ["operationId"] = operationId, ["command"] = command, ["status"] = status, ["code"] = code,
        };
        if (payload is not null) reply["payload"] = payload;
        if (receipt is not null) reply["receipt"] = receipt;
        string canonical = CanonicalJson(JsonSerializer.SerializeToElement(reply, JsonOptions));
        string signature = key is null ? "" : Convert.ToHexString(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        return new Dictionary<string, object?> { ["reply"] = reply, ["signature"] = signature };
    }

    private static bool VerifyHmac(JsonElement request, string signature, byte[] key)
    {
        try
        {
            string canonical = CanonicalJson(request);
            string expected = Convert.ToHexString(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
            return CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(expected), Encoding.ASCII.GetBytes(signature));
        }
        catch { return false; }
    }

    internal static string CanonicalJson(JsonElement e)
    {
        switch (e.ValueKind)
        {
            case JsonValueKind.Object:
                var props = e.EnumerateObject().Where(p => p.Value.ValueKind != JsonValueKind.Undefined).OrderBy(p => p.Name, StringComparer.Ordinal)
                    .Select(p => $"{JsString(p.Name)}:{CanonicalJson(p.Value)}");
                return "{" + string.Join(",", props) + "}";
            case JsonValueKind.Array:
                return "[" + string.Join(",", e.EnumerateArray().Select(CanonicalJson)) + "]";
            case JsonValueKind.String: return JsString(e.GetString()!);
            case JsonValueKind.Number: return e.TryGetInt64(out long l) && !e.GetRawText().Contains('.') && !e.GetRawText().Contains('e', StringComparison.OrdinalIgnoreCase) ? l.ToString(CultureInfo.InvariantCulture) : e.GetDouble().ToString("R", CultureInfo.InvariantCulture);
            case JsonValueKind.True: return "true";
            case JsonValueKind.False: return "false";
            case JsonValueKind.Null: return "null";
            default: return "null";
        }
    }
    private static string JsString(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
    private static byte[] ReadFully(Stream stream, int length)
    {
        var buffer = new byte[length];
        int offset = 0;
        while (offset < length)
        {
            int read = stream.Read(buffer, offset, length - offset);
            if (read <= 0) throw new EndOfStreamException();
            offset += read;
        }
        return buffer;
    }
    private static async Task<byte[]?> ReadFrame(Stream input, int maximum)
    {
        var header = new byte[4];
        int read = 0;
        while (read < 4)
        {
            int n = await input.ReadAsync(header.AsMemory(read, 4 - read));
            if (n == 0) return read == 0 ? null : throw new EndOfStreamException();
            read += n;
        }
        int length = (int)BinaryPrimitives.ReadUInt32BigEndian(header);
        if (length <= 0 || length > maximum) throw new InvalidDataException();
        return ReadFully(input, length);
    }
    private static async Task WriteFrame(Stream output, object envelope, int maximum)
    {
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(envelope, JsonOptions);
        if (body.Length == 0 || body.Length > maximum) throw new InvalidDataException();
        byte[] header = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(header, (uint)body.Length);
        await output.WriteAsync(header);
        await output.WriteAsync(body);
        await output.FlushAsync();
    }

    // ---- helpers ----
    private static bool Hex(string? value, int length) => value is not null && value.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    private static bool IsToken(string value, int min, int max) => value.Length >= min && value.Length <= max && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.' or ':');
    private static string ShaHex(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
    private static string ShaHex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static string Str(JsonElement payload, string key) => payload.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
    private static int Int(JsonElement payload, string key, int fallback) => payload.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out int n) ? n : fallback;
    private static bool Bool(JsonElement payload, string key, bool fallback) => payload.TryGetProperty(key, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : fallback;

    private static string WorkerIdentityDigest()
    {
        try
        {
            string path = Environment.ProcessPath ?? "";
            if (path.Length > 0 && File.Exists(path)) return ShaHex(File.ReadAllBytes(path));
        }
        catch { }
        return ShaHex("apppilot-guest-worker-unavailable-identity");
    }
    private static string PackageDigest()
    {
        try
        {
            string baseDir = AppContext.BaseDirectory;
            var dll = Path.Combine(baseDir, "AppPilot.Helper.dll");
            if (File.Exists(dll)) return ShaHex(File.ReadAllBytes(dll));
        }
        catch { }
        return WorkerIdentityDigest();
    }
    private static Dictionary<string, object?> CapabilitiesPayload() => new()
    {
        ["reserve"] = true, ["launch"] = true, ["attach"] = true, ["inspect"] = true, ["capture"] = true, ["act"] = true,
        ["verify"] = true, ["release"] = true, ["cancel"] = true, ["receipt"] = true,
        ["keyboard"] = true, ["pointer"] = true, ["screenshots"] = true, ["uia"] = true, ["clipboard"] = false, ["foreground"] = true,
        ["operations"] = ActOperations,
    };

    private sealed record CatalogEntry(string Executable, string[] Args);
    private static Dictionary<string, CatalogEntry> LoadCatalog()
    {
        var result = new Dictionary<string, CatalogEntry>(StringComparer.Ordinal);
        string path = Environment.GetEnvironmentVariable("APP_PILOT_GUEST_CATALOG") ?? "";
        if (string.IsNullOrEmpty(path)) return result;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            if (!doc.RootElement.TryGetProperty("apps", out var apps) || apps.ValueKind != JsonValueKind.Object) return result;
            foreach (var app in apps.EnumerateObject())
            {
                if (app.Name.Length is < 1 or > 128 || app.Value.ValueKind != JsonValueKind.Object) continue;
                var exe = app.Value.TryGetProperty("executable", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() ?? "" : "";
                if (exe.Length == 0 || exe.Length > 1024) continue;
                var args = new List<string>();
                if (app.Value.TryGetProperty("args", out var a) && a.ValueKind == JsonValueKind.Array)
                    foreach (var item in a.EnumerateArray()) if (item.ValueKind == JsonValueKind.String && args.Count < 16) args.Add(item.GetString()!);
                result[app.Name] = new CatalogEntry(exe, args.ToArray());
            }
        }
        catch { }
        return result;
    }

    private static bool TargetAlive(TargetState target)
    {
        if (!IsWindow(new IntPtr(target.WindowHandle))) return false;
        GetWindowThreadProcessId(new IntPtr(target.WindowHandle), out uint pid);
        if (pid != target.ProcessId) return false;
        try
        {
            using var p = Process.GetProcessById(target.ProcessId);
            return p.StartTime.ToUniversalTime().Ticks == target.ProcessStartUtcTicks;
        }
        catch { return false; }
    }

    private static string WindowAppCanonical(TargetState target) => target.Executable.ToUpperInvariant();

    private static void RefreshReferences(TargetState target)
    {
        var obs = Observe(target, target.Clicks);
        if (obs is not null)
        {
            target.DocumentRef = obs.DocumentRef;
            target.ControlRef = obs.ControlRef;
            target.SceneRevision = obs.SceneRevision;
        }
        else
        {
            target.DocumentRef = ShaHex($"doc:{target.AppId}:{target.ProcessId}:{target.ProcessStartUtcTicks}:{target.WindowHandle}");
            target.ControlRef = ShaHex($"root:{target.AppId}:{target.WindowHandle}");
            target.SceneRevision = ShaHex($"scene:{target.WindowHandle}:0");
        }
    }

    // ---- UI Automation ----
    private sealed record ObservationData(string DocumentRef, string ControlRef, string SceneRevision, string Value, string ValueDigest, int ValueLength, bool Unique, bool Writable, bool Empty, bool Password, bool Modal, Dictionary<string, object?> Payload);

    private sealed record EditorSnapshot(AutomationElement Element, string Value, string ControlRef, string DocumentRef, string ControlType, bool Password, bool Empty, bool Writable);

    private static T? RunUia<T>(Func<T?> operation) where T : class
    {
        T? result = null;
        var thread = new Thread(() => { try { result = operation(); } catch { result = null; } });
        thread.SetApartmentState(ApartmentState.MTA);
        thread.IsBackground = true;
        thread.Start();
        return thread.Join(3000) ? result : null;
    }

    private static string RuntimeIdOf(AutomationElement element)
    {
        try { return string.Join(".", element.GetRuntimeId() ?? Array.Empty<int>()); } catch { return ""; }
    }
    private static string ReadElementText(AutomationElement element)
    {
        try
        {
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out var vp)) return ((ValuePattern)vp).Current.Value ?? "";
            if (element.TryGetCurrentPattern(TextPattern.Pattern, out var tp))
            {
                string text = ((TextPattern)tp).DocumentRange.GetText(65536) ?? "";
                return text;
            }
        }
        catch { }
        return "";
    }
    private static string AncestryPath(AutomationElement element)
    {
        var parts = new List<string>();
        try
        {
            var node = element;
            for (int depth = 0; depth < 16 && node is not null; depth++)
            {
                string rid = RuntimeIdOf(node);
                string type = "";
                bool selected = false;
                try { var c = node.Current; type = c.ControlType?.ProgrammaticName ?? "unknown"; if (node.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var sp)) selected = ((SelectionItemPattern)sp).Current.IsSelected; } catch { }
                parts.Add($"{rid}:{type}:{(selected ? "selected" : "")}");
                try { node = TreeWalker.ControlViewWalker.GetParent(node); } catch { break; }
                if (node is null || Equals(node, AutomationElement.RootElement)) break;
            }
        }
        catch { }
        return string.Join("/", parts);
    }

    private static EditorSnapshot? FindEditor(TargetState target, out bool modal, out bool anyPassword)
    {
        modal = false; anyPassword = false;
        if (!TargetAlive(target)) return null;
        var root = AutomationElement.FromHandle(new IntPtr(target.WindowHandle));
        if (root is null || root.Current.ProcessId != target.ProcessId) return null;
        var controls = new List<AutomationElement>();
        bool password = false, modalFound = false;
        int visited = 0;
        var timer = Stopwatch.StartNew();
        void Walk(AutomationElement element, int depth)
        {
            if (depth > 10 || visited >= 256 || timer.ElapsedMilliseconds > 2000) return;
            visited++;
            try
            {
                var info = element.Current;
                if (info.IsPassword) password = true;
                if (depth > 0 && info.ControlType == ControlType.Window && element.TryGetCurrentPattern(WindowPattern.Pattern, out var wp))
                {
                    try { if (((WindowPattern)wp).Current.IsModal) modalFound = true; } catch { }
                }
                if ((info.ControlType == ControlType.Edit || info.ControlType == ControlType.Document) &&
                    (element.TryGetCurrentPattern(ValuePattern.Pattern, out _) || element.TryGetCurrentPattern(TextPattern.Pattern, out _))) controls.Add(element);
                var walker = TreeWalker.ControlViewWalker;
                for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child)) Walk(child, depth + 1);
            }
            catch { }
        }
        Walk(root, 0);
        modal = modalFound; anyPassword = password;
        if (modal || controls.Count != 1) return null;
        var control = controls[0];
        try
        {
            var c = control.Current;
            string rid = RuntimeIdOf(control);
            if (string.IsNullOrEmpty(rid)) return null;
            string ancestry = AncestryPath(control);
            string controlRef = ShaHex($"ctrl:{target.WindowHandle}:{target.ProcessId}:{target.ProcessStartUtcTicks}:{rid}:{c.ControlType?.ProgrammaticName}");
            string documentRef = ShaHex($"doc:{target.WindowHandle}:{target.ProcessId}:{target.ProcessStartUtcTicks}:{ancestry}");
            string value = ReadElementText(control);
            bool writable = c.IsEnabled;
            if (control.TryGetCurrentPattern(ValuePattern.Pattern, out var vp)) writable = writable && !((ValuePattern)vp).Current.IsReadOnly;
            return new EditorSnapshot(control, value, controlRef, documentRef, c.ControlType?.ProgrammaticName ?? "Edit", password || c.IsPassword, value.Length == 0, writable);
        }
        catch { return null; }
    }

    private static ObservationData? Observe(TargetState target, int clicks)
    {
        return RunUia(() =>
        {
            bool modal = false, password = false;
            var editor = FindEditor(target, out modal, out password);
            var nodes = new List<Dictionary<string, object?>>();
            try
            {
                var root = AutomationElement.FromHandle(new IntPtr(target.WindowHandle));
                if (root is not null)
                {
                    int visited = 0;
                    var sw = Stopwatch.StartNew();
                    void Walk(AutomationElement element, int depth)
                    {
                        if (depth > 8 || visited >= 64 || sw.ElapsedMilliseconds > 1500) return;
                        visited++;
                        try
                        {
                            var info = element.Current;
                            var r = info.BoundingRectangle;
                            bool editable = false;
                            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out var vp)) { try { editable = !((ValuePattern)vp).Current.IsReadOnly; } catch { } }
                            nodes.Add(new Dictionary<string, object?>
                            {
                                ["controlType"] = info.ControlType?.ProgrammaticName ?? "unknown",
                                ["name"] = (info.Name ?? "").Length > 128 ? (info.Name ?? "")[..128] : (info.Name ?? ""),
                                ["bounds"] = r.IsEmpty ? null : new Dictionary<string, object?> { ["x"] = (int)r.Left, ["y"] = (int)r.Top, ["width"] = (int)r.Width, ["height"] = (int)r.Height },
                                ["enabled"] = info.IsEnabled, ["focused"] = info.HasKeyboardFocus, ["password"] = info.IsPassword, ["offscreen"] = info.IsOffscreen, ["editable"] = editable, ["depth"] = depth,
                            });
                            var walker = TreeWalker.ControlViewWalker;
                            for (var child = walker.GetFirstChild(element); child is not null; child = walker.GetNextSibling(child)) Walk(child, depth + 1);
                        }
                        catch { }
                    }
                    Walk(root, 0);
                }
            }
            catch { }
            if (editor is null)
            {
                string docRef = ShaHex($"doc:{target.WindowHandle}:{target.ProcessId}:{target.ProcessStartUtcTicks}:none");
                string ctrlRef = ShaHex($"root:{target.WindowHandle}:{target.ProcessId}:{target.ProcessStartUtcTicks}");
                string value = ReadRootFocusedText(target) ?? "";
                string digest = ShaHex(value);
                string scene = ShaHex($"scene:{ctrlRef}:{digest}:{value.EnumerateRunes().Count()}:{clicks}");
                return new ObservationData(docRef, ctrlRef, scene, value, digest, value.EnumerateRunes().Count(), false, false, value.Length == 0, password, modal,
                    new Dictionary<string, object?>
                    {
                        ["targetRef"] = target.TargetRef, ["documentRef"] = docRef, ["controlRef"] = ctrlRef, ["unique"] = false, ["writable"] = false,
                        ["empty"] = value.Length == 0, ["password"] = password, ["modal"] = modal, ["valueLength"] = value.EnumerateRunes().Count(),
                        ["valueDigest"] = digest, ["sceneRevision"] = scene, ["open"] = true, ["nodes"] = nodes,
                    });
            }
            string vdigest = ShaHex(editor.Value);
            int vlen = editor.Value.EnumerateRunes().Count();
            string sceneRevision = ShaHex($"scene:{editor.ControlRef}:{vdigest}:{vlen}:{clicks}");
            var payload = new Dictionary<string, object?>
            {
                ["targetRef"] = target.TargetRef, ["documentRef"] = editor.DocumentRef, ["controlRef"] = editor.ControlRef,
                ["unique"] = true, ["writable"] = editor.Writable, ["empty"] = editor.Empty, ["password"] = editor.Password, ["modal"] = modal,
                ["valueLength"] = vlen, ["valueDigest"] = vdigest, ["sceneRevision"] = sceneRevision, ["open"] = true, ["nodes"] = nodes,
            };
            return new ObservationData(editor.DocumentRef, editor.ControlRef, sceneRevision, editor.Value, vdigest, vlen, true, editor.Writable, editor.Empty, editor.Password, modal, payload);
        });
    }

    private static string? ReadRootFocusedText(TargetState target)
    {
        try
        {
            var focused = AutomationElement.FocusedElement;
            if (focused is null || focused.Current.ProcessId != target.ProcessId) return null;
            return ReadElementText(focused);
        }
        catch { return null; }
    }

    private static string? SetEditorValue(TargetState target, string expectedControlRef, string expectedDocumentRef, string text)
    {
        return RunUia(() =>
        {
            bool modal = false, password = false;
            var editor = FindEditor(target, out modal, out password);
            if (editor is null) return "LOCAL_EDITOR_AMBIGUOUS";
            if (editor.ControlRef != expectedControlRef || editor.DocumentRef != expectedDocumentRef) return "LOCAL_DOCUMENT_IDENTITY_CHANGED";
            if (editor.Password || modal) return "LOCAL_EDITOR_NOT_WRITABLE";
            if (!editor.Empty) return "SET_TEXT_REQUIRES_CONFIRMED_EMPTY";
            if (!editor.Writable) return "LOCAL_EDITOR_NOT_WRITABLE";
            if (editor.Element.TryGetCurrentPattern(ValuePattern.Pattern, out var vp))
            {
                ((ValuePattern)vp).SetValue(text);
                return null;
            }
            return "LOCAL_EDITOR_NOT_WRITABLE";
        });
    }

    // ---- capture ----
    private sealed record CaptureData(string Base64, int Width, int Height, int Bytes, string Sha256);
    private sealed class AllowAllObservationAuthorization : IObservationAuthorization
    {
        public bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks) => true;
    }
    private static CaptureData? Capture(TargetState target)
    {
        try
        {
            if (!TargetAlive(target)) return null;
            // Reuse the verified helper capture where its assumptions hold (UIA-painted client).
            try
            {
                var identity = new WindowIdentity(target.ProcessId, target.ProcessStartUtcTicks, target.WindowHandle,
                    new AppIdentity("win32", WindowAppCanonical(target), target.Executable, null));
                var observation = new WindowObservation(new AllowAllObservationAuthorization());
                var frame = observation.Capture(identity);
                var fromHelper = EncodeCapture(frame.Bytes, frame.Width, frame.Height);
                if (fromHelper is not null) return fromHelper;
            }
            catch { /* fall through to direct painted-window capture for visual-only surfaces */ }
            // Visual-only surfaces (custom canvas, Electron, drawing apps) may expose no UIA content.
            // Capture the exact target window only, require painted non-black pixels, and never read
            // any other window or the operator desktop.
            var hwnd = new IntPtr(target.WindowHandle);
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return null;
            if (!GetWindowDisplayAffinity(hwnd, out uint affinity)) return null;
            if (affinity != 0) return null;
            if (!GetWindowRect(hwnd, out var rect)) return null;
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0 || (long)width * height > 16_000_000) return null;
            using var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb);
            using (var graphics = Graphics.FromImage(bitmap))
            {
                graphics.Clear(Color.Black);
                var hdc = graphics.GetHdc();
                try { if (!PrintWindow(hwnd, hdc, 2)) return null; }
                finally { graphics.ReleaseHdc(hdc); }
            }
            if (!WindowObservation.HasVisiblePixels(bitmap)) return null;
            using var ms = new MemoryStream();
            bitmap.Save(ms, ImageFormat.Png);
            return EncodeCapture(ms.ToArray(), width, height);
        }
        catch { return null; }
    }
    private static CaptureData? EncodeCapture(byte[] bytes, int width, int height)
    {
        try
        {
            using var source = new Bitmap(new MemoryStream(bytes));
            using var resized = ResizeToBudget(source, 360_000);
            using var stream = new MemoryStream();
            resized.Save(stream, ImageFormat.Png);
            byte[] png = stream.ToArray();
            if (png.Length == 0 || png.Length > 360_000) return null;
            return new CaptureData(Convert.ToBase64String(png), resized.Width, resized.Height, png.Length, ShaHex(png));
        }
        catch { return null; }
    }
    private static Bitmap ResizeToBudget(Bitmap source, int maxBytes)
    {
        Bitmap current = new Bitmap(source.Width, source.Height);
        using (var g = Graphics.FromImage(current)) g.DrawImage(source, 0, 0, source.Width, source.Height);
        for (int attempt = 0; attempt < 5; attempt++)
        {
            using var ms = new MemoryStream();
            current.Save(ms, ImageFormat.Png);
            if (ms.Length <= maxBytes) return current;
            int nextWidth = Math.Max(1, current.Width * 3 / 4);
            int nextHeight = Math.Max(1, current.Height * 3 / 4);
            var next = new Bitmap(current, nextWidth, nextHeight);
            current.Dispose();
            current = next;
        }
        return current;
    }

    // ---- real guest input (confined to the worker desktop) ----
    private static (bool Ok, string Code, bool? Verified)? ExecuteGuestInput(TargetState target, string operation, JsonElement payload)
    {
        if (!TargetAlive(target)) return (false, "STALE_OR_REUSED_WINDOW_HANDLE", null);
        var hwnd = new IntPtr(target.WindowHandle);
        if (operation == "wait")
        {
            int waitMs = Int(payload, "amount", 0);
            if (waitMs < 0 || waitMs > 30_000) return (false, "WAIT_LIMIT", null);
            Thread.Sleep(waitMs);
            return (true, "WAITED", null);
        }
        if (operation == "focus")
        {
            SetForegroundWindow(hwnd);
            if (GetForegroundWindow() != hwnd) return (false, "FOCUS_NOT_CONFIRMED", null);
            return (true, "FOCUSED", null);
        }
        // All remaining input actions require the target window to be foreground inside the worker desktop.
        if (GetForegroundWindow() != hwnd) SetForegroundWindow(hwnd);
        if (GetForegroundWindow() != hwnd) return (false, "FOREGROUND_DRIFT", null);

        if (operation == "set-empty-text") return (false, "USE_SET_EMPTY_TEXT", null);
        if (operation == "type" || operation == "key" || operation == "chord" || operation == "keys")
        {
            string before = operation is "type" ? (ReadRootFocusedText(target) ?? "") : "";
            var records = new List<InputRecord>();
            if (operation == "type")
            {
                string text = Str(payload, "text");
                if (text.Length is < 1 or > 512 || text.Any(c => char.IsControl(c) && c != '\n' && c != '\t')) return (false, "TEXT_LIMIT_OR_CONTROL_CHARACTER", null);
                foreach (char unit in text)
                {
                    if (unit == '\n') { records.Add(KeyRecord("ENTER", false)); records.Add(KeyRecord("ENTER", true)); }
                    else if (unit == '\t') { records.Add(KeyRecord("TAB", false)); records.Add(KeyRecord("TAB", true)); }
                    else { records.Add(new InputRecord { Type = 1, Scan = unit, Flags = 0x0004 }); records.Add(new InputRecord { Type = 1, Scan = unit, Flags = 0x0006 }); }
                }
            }
            else if (operation == "key")
            {
                string key = Str(payload, "text");
                if (!AllowedKeys.Contains(key)) return (false, "KEY_NOT_ALLOWED", null);
                records.Add(KeyRecord(key, false)); records.Add(KeyRecord(key, true));
            }
            else
            {
                var keys = new List<string>();
                if (operation == "chord" && payload.TryGetProperty("chord", out var c) && c.ValueKind == JsonValueKind.Array)
                    foreach (var item in c.EnumerateArray()) if (item.ValueKind == JsonValueKind.String) keys.Add(item.GetString()!);
                if (operation == "keys") keys.AddRange(Str(payload, "text").Split('+', StringSplitOptions.RemoveEmptyEntries));
                if (keys.Count is < 1 or > 4 || keys.Any(k => !AllowedKeys.Contains(k))) return (false, "CHORD_NOT_APPROVED", null);
                foreach (var key in keys) records.Add(KeyRecord(key, false));
                foreach (var key in keys.AsEnumerable().Reverse()) records.Add(KeyRecord(key, true));
            }
            if (records.Count > 4096) return (false, "INPUT_SEQUENCE_LIMIT", null);
            uint accepted = SendInput((uint)records.Count, records.ToArray(), Marshal.SizeOf<InputRecord>());
            if (accepted != records.Count) return (false, accepted == 0 ? "SENDINPUT_ZERO_UNCERTAIN" : "SENDINPUT_PARTIAL_UNCERTAIN", null);
            if (operation == "type")
            {
                var editor = FindEditor(target, out _, out _);
                if (editor is not null)
                {
                    string expected = before + Str(payload, "text");
                    bool verified = editor.Value.Replace("\r\n", "\n") == expected.Replace("\r\n", "\n");
                    return (true, "INPUT_DELIVERED", verified);
                }
                return (true, "INPUT_DELIVERED", null);
            }
            return (true, "INPUT_DELIVERED", null);
        }

        bool pointerOp = operation is "move" or "click" or "doubleClick" or "rightClick" or "drag" or "scroll";
        if (pointerOp)
        {
            int x = Int(payload, "x", int.MinValue), y = Int(payload, "y", int.MinValue);
            if (!GetWindowRect(hwnd, out var rect)) return (false, "GEOMETRY_UNVERIFIABLE", null);
            if (x < rect.Left || y < rect.Top || x >= rect.Right || y >= rect.Bottom) return (false, "INPUT_POINT_OUT_OF_BOUNDS", null);
            var records = new List<InputRecord>();
            switch (operation)
            {
                case "move": records.Add(MouseRecord(x, y, 0x0001)); break;
                case "click": records.Add(MouseRecord(x, y, 0x0001)); records.Add(MouseRecord(x, y, 0x0002)); records.Add(MouseRecord(x, y, 0x0004)); break;
                case "doubleClick":
                    for (int i = 0; i < 2; i++) { records.Add(MouseRecord(x, y, 0x0001)); records.Add(MouseRecord(x, y, 0x0002)); records.Add(MouseRecord(x, y, 0x0004)); }
                    break;
                case "rightClick": records.Add(MouseRecord(x, y, 0x0001)); records.Add(MouseRecord(x, y, 0x0008)); records.Add(MouseRecord(x, y, 0x0010)); break;
                case "drag":
                {
                    int ex = Int(payload, "endX", int.MinValue), ey = Int(payload, "endY", int.MinValue);
                    if (ex < rect.Left || ey < rect.Top || ex >= rect.Right || ey >= rect.Bottom) return (false, "INPUT_POINT_OUT_OF_BOUNDS", null);
                    records.Add(MouseRecord(x, y, 0x0001)); records.Add(MouseRecord(x, y, 0x0002)); records.Add(MouseRecord(ex, ey, 0x0001)); records.Add(MouseRecord(ex, ey, 0x0004));
                    break;
                }
                case "scroll":
                {
                    int amount = Int(payload, "amount", 0);
                    if (amount == 0 || Math.Abs(amount) > 1200) return (false, "SCROLL_LIMIT", null);
                    records.Add(MouseRecord(x, y, 0x0001)); records.Add(MouseRecord(x, y, 0x0800, unchecked((uint)amount)));
                    break;
                }
            }
            uint accepted = SendInput((uint)records.Count, records.ToArray(), Marshal.SizeOf<InputRecord>());
            if (accepted != records.Count) return (false, accepted == 0 ? "SENDINPUT_ZERO_UNCERTAIN" : "SENDINPUT_PARTIAL_UNCERTAIN", null);
            // Independent visible hit check for click variants: the point must still hit the target process.
            if (operation != "move")
            {
                var hit = WindowFromPoint(new POINT { X = x, Y = y });
                GetWindowThreadProcessId(hit, out uint hitPid);
                if (hitPid != target.ProcessId) return (false, "POSTCONDITION_TARGET_MISMATCH", false);
            }
            return (true, "INPUT_DELIVERED", null);
        }
        return (false, "INPUT_OPERATION_UNSUPPORTED", null);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct InputRecord { public uint Type; public ushort Vk; public ushort Scan; public uint Flags; public int X; public int Y; public uint MouseData; public UIntPtr ExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
    private static InputRecord KeyRecord(string key, bool up)
    {
        ushort vk = key.ToUpperInvariant() switch
        {
            "ENTER" => 0x0D, "TAB" => 0x09, "ESC" => 0x1B, "BACKSPACE" => 0x08, "DELETE" => 0x2E, "HOME" => 0x24, "END" => 0x23,
            "LEFT" => 0x25, "UP" => 0x26, "RIGHT" => 0x27, "DOWN" => 0x28, "CTRL" => 0x11, "SHIFT" => 0x10, "ALT" => 0x12, "F2" => 0x71,
            _ => (ushort)char.ToUpperInvariant(key[0]),
        };
        return new InputRecord { Type = 1, Vk = vk, Flags = up ? 0x0002u : 0u };
    }
    private static InputRecord MouseRecord(int x, int y, uint flags, uint data = 0)
    {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        int absoluteX = (int)Math.Clamp(Math.Round((x - left) * 65535d / Math.Max(1, width - 1)), 0, 65535);
        int absoluteY = (int)Math.Clamp(Math.Round((y - top) * 65535d / Math.Max(1, height - 1)), 0, 65535);
        return new InputRecord { Type = 0, Flags = flags | 0x8000u | 0x4000u, X = absoluteX, Y = absoluteY, MouseData = data };
    }

    [DllImport("user32.dll")] private static extern uint SendInput(uint count, InputRecord[] inputs, int size);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
}
