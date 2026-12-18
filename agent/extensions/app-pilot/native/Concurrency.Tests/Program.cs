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

    private static byte[] RequestBytes(string command, int version = 1, string method = "local-uia", bool extra = false)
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
        if (extra) writer.WriteString("extra", "field");
        writer.WriteEndObject();
        writer.WriteEndObject();
        writer.Flush();
        return stream.ToArray();
    }

    public static int Main()
    {
        var vector = new LocalSemanticRequest(1, "s1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 2, "inspect", "local-uia", "env1", "inspect",
            new LocalSemanticTargetDto("notepad", 42, "1234", "10"), "doc-1", "editor-1", null, null, null, 5000, null);
        const string expectedCanonical = "[1,\"s1\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",2,\"inspect\",\"local-uia\",\"env1\",\"inspect\",[\"notepad\",42,\"1234\",\"10\"],\"doc-1\",\"editor-1\",null,null,null,5000,null]";
        Check(LocalSemanticProtocol.Canonical(vector) == expectedCanonical, "cross-language canonical vector");
        var key = Enumerable.Repeat((byte)7, 32).ToArray();
        Check(LocalSemanticProtocol.Sign(vector, key) == "8e22bf2a4483bf9f3ccdb4770be52c278462eedf67af8ec04b512faede18e6d8", "cross-language HMAC golden vector");
        Check(LocalSemanticProtocol.Commands.All(c => !LocalSemanticProtocol.ForegroundCommands.Contains(c)), "local semantic commands contain no foreground input command");

        var dispatcherState = new SemanticWorkerHost.SessionState();
        var foreground = SemanticWorkerHost.Dispatch(RequestBytes("type"), dispatcherState);
        Check(foreground.Code == "FOREGROUND_INPUT_NOT_ALLOWED" && foreground.Status == "denied", "valid-shaped foreground command refused");
        var oldVersion = SemanticWorkerHost.Dispatch(RequestBytes("inspect", version: 0), new SemanticWorkerHost.SessionState());
        Check(oldVersion.Code == "PROTOCOL_VERSION_MISMATCH", "old protocol version refused");
        var wrongMethod = SemanticWorkerHost.Dispatch(RequestBytes("inspect", method: "worker-ui"), new SemanticWorkerHost.SessionState());
        Check(wrongMethod.Code == "METHOD_MISMATCH", "wrong method refused");
        var extra = SemanticWorkerHost.Dispatch(RequestBytes("inspect", extra: true), new SemanticWorkerHost.SessionState());
        Check(extra.Code == "EXTRA_FIELD", "unknown/extra field refused");
        var ungranted = SemanticWorkerHost.Dispatch(RequestBytes("inspect"), new SemanticWorkerHost.SessionState());
        Check(ungranted.Status == "denied" && ungranted.Code == "NOT_GREETED", "semantic action requires zero-grant-separate handshake/authentication");
        Console.WriteLine(_failures == 0 ? "ALL CONCURRENCY CONTRACT TESTS PASSED" : $"{_failures} CONCURRENCY CONTRACT TEST(S) FAILED");
        return _failures == 0 ? 0 : 1;
    }
}
