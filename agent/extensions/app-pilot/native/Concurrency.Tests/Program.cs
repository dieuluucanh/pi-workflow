using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using AppPilot.Helper;

namespace AppPilot.Concurrency.Tests;

internal static class Program
{
    private static int _failures;
    private static void Check(bool condition, string name)
    {
        if (condition) { Console.WriteLine($"PASS {name}"); return; }
        _failures++; Console.WriteLine($"FAIL {name}");
    }

    private static byte[] RequestBytes(string command, int version = 2, string method = "local-uia", bool extra = false, string? payloadJson = null)
    {
        using var stream = new MemoryStream();
        using var writer = new Utf8JsonWriter(stream);
        writer.WriteStartObject();
        writer.WriteStartObject("request");
        writer.WriteNumber("version", version);
        writer.WriteString("session", "s1");
        writer.WriteString("owner", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        writer.WriteNumber("sequence", 2);
        writer.WriteString("command", command);
        writer.WriteString("method", method);
        writer.WriteString("environment", "env1");
        writer.WriteString("operation", "inspect");
        writer.WriteStartObject("target");
        writer.WriteString("app", "notepad");
        writer.WriteNumber("processId", 42);
        writer.WriteString("processStartUtcTicks", "1234");
        writer.WriteString("windowHandle", "10");
        writer.WriteEndObject();
        writer.WriteString("documentRef", "doc-1");
        writer.WriteString("controlRef", "editor-1");
        writer.WriteNumber("deadlineMonoMs", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 5000);
        if (payloadJson is not null) { writer.WritePropertyName("payload"); writer.WriteRawValue(payloadJson); }
        if (extra) writer.WriteString("extra", "field");
        writer.WriteEndObject();
        writer.WriteEndObject();
        writer.Flush();
        return stream.ToArray();
    }

    public static int Main()
    {
        var vector = new LocalSemanticRequest(2, "s1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 2, "inspect", "local-uia", "env1", "inspect",
            new LocalSemanticTargetDto("notepad", 42, "1234", "10"), "doc-1", "editor-1", null, null, null, null, null, null, 5000, null);
        const string expectedCanonical = "[2,\"s1\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",2,\"inspect\",\"local-uia\",\"env1\",\"inspect\",[\"notepad\",42,\"1234\",\"10\"],\"doc-1\",\"editor-1\",null,null,null,null,null,null,5000,null]";
        Check(LocalSemanticProtocol.Canonical(vector) == expectedCanonical, "cross-language v2 canonical vector");
        var key = Enumerable.Repeat((byte)7, 32).ToArray();
        Check(LocalSemanticProtocol.Sign(vector, key) == "6dfb822ad9aa684f048ef2e785f36b9697dd2e1e0f10bffbc8764b8e31ec9aa4", "cross-language v2 HMAC golden vector");
        var invokeVector = new LocalSemanticRequest(2, "s1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 3, "invoke", "local-uia", "env1", "invoke",
            new LocalSemanticTargetDto("notepad", 42, "1234", "10"), "doc-1", "editor-1", new string('1', 64), new string('2', 64),
            LocalSemanticProtocol.TargetIdentity(new LocalSemanticTargetDto("notepad", 42, "1234", "10")), new string('b', 64), 1, new string('c', 64), 5000, null);
        Check(LocalSemanticProtocol.Canonical(invokeVector) == "[2,\"s1\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",3,\"invoke\",\"local-uia\",\"env1\",\"invoke\",[\"notepad\",42,\"1234\",\"10\"],\"doc-1\",\"editor-1\",\"" + new string('1', 64) + "\",\"" + new string('2', 64) + "\",\"" + LocalSemanticProtocol.TargetIdentity(new LocalSemanticTargetDto("notepad", 42, "1234", "10")) + "\",\"" + new string('b', 64) + "\",1,\"" + new string('c', 64) + "\",5000,null]", "v2 node-bound invoke canonical vector");
        Check(LocalSemanticProtocol.Sign(invokeVector, key) == "c4d694458b677708ee8068fd50fce85e66eea1a5d5122dbd69510262e8d2e4ee", "v2 node-bound invoke HMAC vector");
        var setValueVector = invokeVector with { Sequence = 4, Command = "set-value", Operation = "set-value", Payload = new LocalSemanticPayloadDto(Value: "new", ExpectedValue: "old") };
        Check(LocalSemanticProtocol.Canonical(setValueVector).EndsWith("[null,\"old\",null,null,\"new\",null,null]]", StringComparison.Ordinal), "v2 set-value payload canonical vector");
        Check(LocalSemanticProtocol.Sign(setValueVector, key) == "9da3b1545ea5e9bc80a6b9daa9fda7fe2f5449350a356018f9e10fba2be3eea6", "v2 set-value HMAC vector");
        Check(LocalSemanticProtocol.Commands.All(c => !LocalSemanticProtocol.ForegroundCommands.Contains(c)), "local semantic commands contain no foreground input command");
        Check(LocalSemanticProtocol.BackgroundActions.All(action => LocalSemanticProtocol.Commands.Contains(action)), "all closed background actions are commands");
        Check(LocalSemanticProtocol.ForegroundCommands.Contains("pointer-scroll") && LocalSemanticProtocol.ForegroundCommands.Contains("type"), "foreground commands remain explicitly refused");
        Check(LocalSemanticProtocol.BoundedText("fixture-secret", 80, true).Text == "[REDACTED]", "password text is always redacted");
        var bounded = LocalSemanticProtocol.BoundedText("a\u0001bcdef", 3, false);
        Check(bounded.Text == "abc" && bounded.Truncated, "bounded label strips control chars and truncates");
        Check(LocalSemanticProtocol.ValidateCommandPayload(new LocalSemanticRequest(2, "s", "a", 1, "set-value", "local-uia", "e", "set-value", new LocalSemanticTargetDto("a", 1, "1", "1"), "d", "c", null, null, null, null, null, null, 1, new LocalSemanticPayloadDto(Value: "x"))) == "PAYLOAD_INVALID", "set-value requires the old value binding");
        Check(LocalSemanticProtocol.ValidateCommandPayload(new LocalSemanticRequest(2, "s", "a", 1, "scroll", "local-uia", "e", "scroll", new LocalSemanticTargetDto("a", 1, "1", "1"), "d", "c", null, null, null, null, null, null, 1, new LocalSemanticPayloadDto(Amount: 0))) == "PAYLOAD_INVALID", "zero scroll amount refused");
        Check(LocalSemanticProtocol.ValidateCommandPayload(new LocalSemanticRequest(2, "s", "a", 1, "expand-collapse", "local-uia", "e", "expand-collapse", new LocalSemanticTargetDto("a", 1, "1", "1"), "d", "c", null, null, null, null, null, null, 1, new LocalSemanticPayloadDto(Action: "bogus"))) == "PAYLOAD_INVALID", "unknown expand action refused");

        var dispatcherState = new SemanticWorkerHost.SessionState();
        var foreground = SemanticWorkerHost.Dispatch(RequestBytes("type"), dispatcherState);
        Check(foreground.Code == "FOREGROUND_INPUT_NOT_ALLOWED" && foreground.Status == "denied", "valid-shaped foreground command refused");
        var pointerScroll = SemanticWorkerHost.Dispatch(RequestBytes("pointer-scroll"), new SemanticWorkerHost.SessionState());
        Check(pointerScroll.Code == "FOREGROUND_INPUT_NOT_ALLOWED", "foreground pointer scroll refused");
        var oldVersion = SemanticWorkerHost.Dispatch(RequestBytes("inspect", version: 1), new SemanticWorkerHost.SessionState());
        Check(oldVersion.Code == "PROTOCOL_VERSION_MISMATCH", "old protocol version refused");
        var badPayload = SemanticWorkerHost.Dispatch(RequestBytes("scroll", payloadJson: "{\"amount\":\"bad\"}"), new SemanticWorkerHost.SessionState());
        Check(badPayload.Code == "PAYLOAD_INVALID", "non-numeric scroll amount refused before handshake");
        var wrongMethod = SemanticWorkerHost.Dispatch(RequestBytes("inspect", method: "worker-ui"), new SemanticWorkerHost.SessionState());
        Check(wrongMethod.Code == "METHOD_MISMATCH", "wrong method refused");
        var extra = SemanticWorkerHost.Dispatch(RequestBytes("inspect", extra: true), new SemanticWorkerHost.SessionState());
        Check(extra.Code == "EXTRA_FIELD", "unknown/extra field refused");
        var ungranted = SemanticWorkerHost.Dispatch(RequestBytes("inspect"), new SemanticWorkerHost.SessionState());
        Check(ungranted.Status == "denied" && ungranted.Code == "NOT_GREETED", "semantic action requires zero-grant-separate handshake/authentication");
        RunFailureClassificationTests();
        RunGuestWorkerProtocolTests();
        try { ReservationExclusionTests.Run(); }
        catch (Exception ex) { _failures++; Console.WriteLine("FAIL native reservation exclusion policy: " + ex.Message); }
        Console.WriteLine(_failures == 0 ? "ALL CONCURRENCY CONTRACT TESTS PASSED" : $"{_failures} CONCURRENCY CONTRACT TEST(S) FAILED");
        return _failures == 0 ? 0 : 1;
    }
    private static void RunFailureClassificationTests()
    {
        // The exact classification matrix: a pre-dispatch non-timeout failure is a
        // refusal; a timed-out write is uncertain regardless of the dispatch flag; a
        // timed-out read is an error; missing error text is a local UIA failure.
        (bool Dispatched, string Command, string? Error, string Status, string Code)[] matrix =
        [
            (false, "invoke", "LOCAL_NODE_STALE", "denied", "LOCAL_NODE_STALE"),
            (false, "invoke", "LOCAL_UI_TIMEOUT", "error", "LOCAL_SEMANTIC_ACTION_UNCERTAIN"),
            (true, "invoke", "LOCAL_UI_TIMEOUT", "error", "LOCAL_SEMANTIC_ACTION_UNCERTAIN"),
            (true, "set-value", "LOCAL_VALUE_BINDING_MISMATCH", "error", "LOCAL_VALUE_BINDING_MISMATCH"),
            (false, "invoke", null, "error", "LOCAL_UI_UNAVAILABLE"),
            (false, "read", "LOCAL_UI_TIMEOUT", "error", "LOCAL_UI_TIMEOUT"),
        ];
        foreach (var expected in matrix)
        {
            var actual = SemanticWorkerHost.ClassifyRunFailure(expected.Dispatched, expected.Command, expected.Error);
            Check(actual.Status == expected.Status && actual.Code == expected.Code,
                $"run failure classification ({expected.Dispatched}, {expected.Command}, {expected.Error ?? "null"}) -> {expected.Status}/{expected.Code}");
        }
    }

    private static byte[] GuestFrame(string command, long sequence, string payloadJson, byte[] key, string session = "sess-guest", string operationId = "op-12345678")
    {
        long deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 5000;
        string requestJson = $"{{\"version\":1,\"session\":\"{session}\",\"sender\":\"host-1\",\"recipient\":\"worker-1\",\"sequence\":{sequence},\"operationId\":\"{operationId}\",\"attempt\":\"a1\",\"command\":\"{command}\",\"payload\":{payloadJson},\"deadlineMonoMs\":{deadline}}}";
        using var doc = JsonDocument.Parse(requestJson);
        string canonical = GuestWorker.CanonicalJson(doc.RootElement);
        string signature = Convert.ToHexString(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        string envelope = $"{{\"request\":{requestJson},\"signature\":\"{signature}\"}}";
        byte[] body = Encoding.UTF8.GetBytes(envelope);
        byte[] frame = new byte[body.Length + 4];
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(frame, (uint)body.Length);
        body.CopyTo(frame, 4);
        return frame;
    }

    private static void RunGuestWorkerProtocolTests()
    {
        var key = Enumerable.Repeat((byte)9, 32).ToArray();
        Environment.SetEnvironmentVariable("APP_PILOT_GUEST_CHANNEL_KEY", Convert.ToHexString(key).ToLowerInvariant());
        using var input = new MemoryStream();
        foreach (var frame in new[]
        {
            GuestFrame("hello", 1, "{}", key),
            GuestFrame("capabilities", 2, "{}", key),
            GuestFrame("reserve", 3, "{\"targetRef\":\"worker-target\"}", key),
            GuestFrame("act", 4, "{\"operation\":\"shell\"}", key),
            GuestFrame("capabilities", 2, "{}", key),
        }) input.Write(frame);
        input.Position = 0;
        using var output = new MemoryStream();
        var task = GuestWorker.RunAsync(input, output);
        task.GetAwaiter().GetResult();
        output.Position = 0;
        var replies = new List<JsonElement>();
        while (output.Position < output.Length)
        {
            var header = new byte[4];
            output.ReadExactly(header);
            int len = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(header);
            var body = new byte[len];
            output.ReadExactly(body);
            using var doc = JsonDocument.Parse(body);
            replies.Add(doc.RootElement.GetProperty("reply").Clone());
        }
        Check(replies.Count == 5, "guest worker replies to every framed request");
        if (replies.Count == 5)
        {
            Check(replies[0].GetProperty("status").GetString() == "ok" && replies[0].GetProperty("code").GetString() == "WORKER_READY", "guest worker hello authenticates");
            Check(replies[0].GetProperty("payload").GetProperty("simulated").GetBoolean() == false, "real guest worker never reports simulated");
            Check(replies[1].GetProperty("payload").GetProperty("capabilities").GetProperty("keyboard").GetBoolean(), "guest worker advertises real keyboard fidelity");
            Check(replies[2].GetProperty("status").GetString() == "denied" && replies[2].GetProperty("code").GetString() == "TARGET_NOT_IN_CATALOG", "guest reserve refuses unknown target");
            Check(replies[3].GetProperty("status").GetString() == "denied" && replies[3].GetProperty("code").GetString() == "PAYLOAD_INVALID", "guest act rejects unknown operation schema");
            Check(replies[4].GetProperty("status").GetString() == "denied" && replies[4].GetProperty("code").GetString() == "REPLAY_REJECTED", "guest rejects replayed sequence");
        }
        // Wrong signature must refuse before handshake.
        using var badInput = new MemoryStream();
        var badFrame = GuestFrame("hello", 1, "{}", key);
        // Corrupt one signature hex digit in the envelope body.
        var badBody = badFrame.AsSpan(4).ToArray();
        string text = Encoding.UTF8.GetString(badBody);
        int sigIndex = text.LastIndexOf("\"signature\":\"", StringComparison.Ordinal);
        if (sigIndex >= 0)
        {
            char[] chars = text.ToCharArray();
            int pos = sigIndex + "\"signature\":\"".Length;
            chars[pos] = chars[pos] == 'a' ? 'b' : 'a';
            var replaced = Encoding.UTF8.GetBytes(new string(chars));
            using var badStream = new MemoryStream();
            byte[] header = new byte[4];
            System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(header, (uint)replaced.Length);
            badStream.Write(header); badStream.Write(replaced); badStream.Position = 0;
            using var badOutput = new MemoryStream();
            GuestWorker.RunAsync(badStream, badOutput).GetAwaiter().GetResult();
            badOutput.Position = 0;
            if (badOutput.Length > 4)
            {
                var h = new byte[4]; badOutput.ReadExactly(h);
                var b = new byte[(int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(h)]; badOutput.ReadExactly(b);
                using var doc = JsonDocument.Parse(b);
                Check(doc.RootElement.GetProperty("reply").GetProperty("code").GetString() == "AUTHENTICATION_FAILED", "guest hello with wrong signature refused");
            }
            else Check(false, "guest hello with wrong signature produced a reply");
        }
        Environment.SetEnvironmentVariable("APP_PILOT_GUEST_CHANNEL_KEY", null);
    }

}
