namespace AppPilot.Helper;

internal interface IObservationAuthorization
{
    bool Allows(string operation, string canonicalAppId, int processId, long processStartUtcTicks);
}
internal sealed record AppIdentity(string Kind, string CanonicalId, string? Executable, string? PackageFamily, bool Verified = true);
internal sealed record WindowIdentity(int ProcessId, long ProcessStartUtcTicks, long Handle, AppIdentity App);
internal sealed record PhysicalRect(int X, int Y, int Width, int Height);
internal sealed record MonitorInfo(string Device, PhysicalRect Bounds, uint DpiX, uint DpiY);
internal sealed record WindowEntry(WindowIdentity Identity, string Title, bool Visible, bool Minimized, bool Foreground, bool Cloaked, PhysicalRect Bounds, MonitorInfo? Monitor);
internal sealed record UiaNode(int Depth, string ControlType, string Name, bool IsPassword, bool IsOffscreen, PhysicalRect? Bounds);
internal sealed record Snapshot(WindowEntry Window, IReadOnlyList<UiaNode> Nodes, bool Truncated, string? BlockedReason);
internal sealed record CapturedFrame(string FrameId, long CapturedAtUtcTicks, PhysicalRect Bounds, MonitorInfo? Monitor, int Width, int Height, string MimeType, byte[] Bytes, int PrivacyMapVersion, IReadOnlyList<PhysicalRect> ProtectedRegions, string PrivacyCoverage);
internal interface IAuthenticatedObservationBackend
{
    IReadOnlyList<WindowEntry> EnumerateProcess(string app, int processId, long processStartUtcTicks);
    WindowEntry ValidateCurrent(WindowIdentity target);
    Snapshot Observe(WindowIdentity target);
    CapturedFrame Capture(WindowIdentity target);
    void EnsureTargetSet(WindowIdentity target);
}
internal enum InputDelivery { NotDelivered, NoInput, Delivered, Uncertain }
internal enum PostconditionState { Unverified, Verified, Failed }
internal sealed record InputResult(InputDelivery Delivery, string Code, PostconditionState Postcondition = PostconditionState.Unverified);
internal interface IWorkerGuardianBinding : IDisposable
{
    bool Stage(string owner, string session, long generation, long sequence, long grantSequence, string action, string frameId, string payloadDigest, string tag);
}
