using System.Text.Json.Serialization;

namespace AppPilot.Helper;

// The domain types deliberately do not serialize directly: HWNDs and ticks are not JSON numbers.
internal sealed record WireRect([property: JsonPropertyName("x")] int X, [property: JsonPropertyName("y")] int Y,
    [property: JsonPropertyName("width")] int Width, [property: JsonPropertyName("height")] int Height)
{
    internal static WireRect From(PhysicalRect r) => new(r.X, r.Y, r.Width, r.Height);
}
internal sealed record WireMonitor([property: JsonPropertyName("device")] string Device, [property: JsonPropertyName("bounds")] WireRect Bounds,
    [property: JsonPropertyName("dpiX")] uint DpiX, [property: JsonPropertyName("dpiY")] uint DpiY)
{
    internal static WireMonitor? From(MonitorInfo? m) => m is null ? null : new(m.Device, WireRect.From(m.Bounds), m.DpiX, m.DpiY);
}
internal sealed record WireApp([property: JsonPropertyName("kind")] string Kind, [property: JsonPropertyName("canonicalId")] string CanonicalId,
    [property: JsonPropertyName("executable")] string? Executable, [property: JsonPropertyName("packageFamily")] string? PackageFamily,
    [property: JsonPropertyName("verified")] bool Verified);
internal sealed record WireWindowIdentity([property: JsonPropertyName("processId")] int ProcessId, [property: JsonPropertyName("processStartUtcTicks")] string ProcessStartUtcTicks,
    [property: JsonPropertyName("windowHandle")] string WindowHandle, [property: JsonPropertyName("app")] WireApp App);
internal sealed record WireWindow([property: JsonPropertyName("identity")] WireWindowIdentity Identity, [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("visible")] bool Visible, [property: JsonPropertyName("minimized")] bool Minimized,
    [property: JsonPropertyName("foreground")] bool Foreground, [property: JsonPropertyName("cloaked")] bool Cloaked,
    [property: JsonPropertyName("bounds")] WireRect Bounds, [property: JsonPropertyName("monitor")] WireMonitor? Monitor);
internal sealed record WireNode([property: JsonPropertyName("depth")] int Depth, [property: JsonPropertyName("controlType")] string ControlType,
    [property: JsonPropertyName("name")] string Name, [property: JsonPropertyName("isPassword")] bool IsPassword,
    [property: JsonPropertyName("isOffscreen")] bool IsOffscreen, [property: JsonPropertyName("bounds")] WireRect? Bounds);
internal sealed record WireSnapshot([property: JsonPropertyName("window")] WireWindow Window, [property: JsonPropertyName("nodes")] WireNode[] Nodes,
    [property: JsonPropertyName("truncated")] bool Truncated, [property: JsonPropertyName("blockedReason")] string? BlockedReason)
{
    internal static WireSnapshot From(Snapshot snapshot)
    {
        var w = snapshot.Window;
        var id = w.Identity;
        var app = id.App;
        var window = new WireWindow(new(id.ProcessId, NativeWire.Decimal(id.ProcessStartUtcTicks), NativeWire.Handle(id.Handle),
            new(app.Kind, app.CanonicalId, app.Executable, app.PackageFamily, app.Verified)), "[REDACTED]", w.Visible, w.Minimized, w.Foreground, w.Cloaked, WireRect.From(w.Bounds), WireMonitor.From(w.Monitor));
        var bounded = snapshot.Nodes.Take(256).Where(n => n.Depth is >= 0 and <= 12 && n.ControlType.Length is > 0 and <= 512)
            .Select(n => new WireNode(n.Depth, n.ControlType, "[REDACTED]", n.IsPassword, n.IsOffscreen, n.Bounds is null ? null : WireRect.From(n.Bounds))).ToArray();
        bool truncated = snapshot.Truncated || bounded.Length != snapshot.Nodes.Count;
        string? reason = snapshot.BlockedReason is "UIA_TIME_LIMIT_OR_UNVERIFIABLE" or "UIA_BYTE_LIMIT" or "UIA_SNAPSHOT_INCOMPLETE" or "PACKAGED_IDENTITY_UNAVAILABLE"
            ? snapshot.BlockedReason : snapshot.BlockedReason is not null ? "OBSERVATION_BLOCKED" : truncated ? "UIA_SNAPSHOT_INCOMPLETE" : null;
        var result = new WireSnapshot(window, bounded, truncated, reason);
        return NativeWire.Encode(result).Length <= 256 * 1024 ? result : new(window, [], true, "UIA_BYTE_LIMIT");
    }
}
internal sealed record WireObservedTarget([property: JsonPropertyName("frameId")] string FrameId, [property: JsonPropertyName("windowHandle")] string WindowHandle,
    [property: JsonPropertyName("x")] int X, [property: JsonPropertyName("y")] int Y, [property: JsonPropertyName("width")] int Width,
    [property: JsonPropertyName("height")] int Height, [property: JsonPropertyName("dpiX")] uint DpiX, [property: JsonPropertyName("dpiY")] uint DpiY,
    [property: JsonPropertyName("capturedAtUtcTicks")] string CapturedAtUtcTicks);
internal sealed record WireDiscovery([property: JsonPropertyName("observation")] WireSnapshot Observation, [property: JsonPropertyName("target")] WireObservedTarget? Target);
internal sealed record WireProbe([property: JsonPropertyName("target")] WireObservedTarget Target, [property: JsonPropertyName("foreground")] bool Foreground);
internal sealed record WireCapture([property: JsonPropertyName("frameId")] string FrameId, [property: JsonPropertyName("capturedAtUtcTicks")] string CapturedAtUtcTicks,
    [property: JsonPropertyName("bounds")] WireRect Bounds, [property: JsonPropertyName("monitor")] WireMonitor? Monitor,
    [property: JsonPropertyName("width")] int Width, [property: JsonPropertyName("height")] int Height, [property: JsonPropertyName("mimeType")] string MimeType,
    [property: JsonPropertyName("bytes")] byte[] Bytes, [property: JsonPropertyName("privacyMapVersion")] int PrivacyMapVersion,
    [property: JsonPropertyName("protectedRegions")] WireRect[] ProtectedRegions, [property: JsonPropertyName("privacyCoverage")] string PrivacyCoverage)
{
    internal static WireCapture From(CapturedFrame frame)
    {
        if (frame.Bytes.Length is <= 0 or > 8 * 1024 * 1024 || frame.Width <= 0 || frame.Height <= 0 ||
            (long)frame.Width * frame.Height > 16_000_000 || frame.Monitor is null || frame.ProtectedRegions.Count > 256 ||
            frame.PrivacyMapVersion != 1 || frame.CapturedAtUtcTicks <= 0 || !NativeWire.Hex(frame.FrameId, 64) || frame.MimeType != "image/png") throw new InvalidDataException();
        return new(frame.FrameId, NativeWire.Decimal(frame.CapturedAtUtcTicks), WireRect.From(frame.Bounds), WireMonitor.From(frame.Monitor),
            frame.Width, frame.Height, frame.MimeType, frame.Bytes, frame.PrivacyMapVersion, frame.ProtectedRegions.Select(WireRect.From).ToArray(), frame.PrivacyCoverage);
    }
}
