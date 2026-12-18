using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace AppPilot.JournalHost;

/// <summary>
/// Bounded, separately-versioned journal file host. It owns only the Win32
/// publication/lock primitives that Node cannot reach:
///   LockFileEx(LOCKFILE_EXCLUSIVE_LOCK|LOCKFILE_FAIL_IMMEDIATELY)
///   CreateFileW(CREATE_NEW|FILE_FLAG_WRITE_THROUGH)
///   WriteFile + FlushFileBuffers
///   MoveFileExW(MOVEFILE_WRITE_THROUGH) without REPLACE_EXISTING/COPY_ALLOWED
/// It never deletes the fixed writer lock file and never interprets journal semantics.
/// </summary>
internal static class Program
{
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint FileShareRead = 0x00000001;
    private const uint FileShareWrite = 0x00000002;
    private const uint FileShareDelete = 0x00000004;
    private const uint OpenAlways = 4;
    private const uint CreateNew = 1;
    private const uint FileAttributeNormal = 0x00000080;
    private const uint FileFlagWriteThrough = 0x80000000;
    private const uint LockfileExclusiveLock = 0x00000002;
    private const uint LockfileFailImmediately = 0x00000001;
    private const uint MovefileWriteThrough = 0x00000008;
    private const int ErrorFileExists = 80;
    private const int ErrorAlreadyExists = 183;
    private const int ErrorLockViolation = 33;
    private const int MaxRequestBytes = 256 * 1024;
    private const int MaxResponseBytes = 256 * 1024;
    private const int MaxHandles = 8;
    private const int MaxReadBytes = 1024 * 1024;
    private const string Protocol = "app-pilot-journal-host-v1";

    private static readonly Dictionary<int, SafeFileHandle> Handles = new();
    private static SafeFileHandle? _writerLock;
    private static int _nextHandle = 1;
    private static bool _running = true;
    /// <summary>Canonical store root supplied by the owner; every path operation must stay under it.</summary>
    private static string? _root;

    [StructLayout(LayoutKind.Sequential)]
    private struct Overlapped
    {
        public IntPtr Internal;
        public IntPtr InternalHigh;
        public uint Offset;
        public uint OffsetHigh;
        public IntPtr Event;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(SafeFileHandle file, byte[] buffer, uint bytesToWrite, out uint bytesWritten, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(SafeFileHandle file);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool LockFileEx(SafeFileHandle file, uint flags, uint reserved, uint low, uint high, ref Overlapped overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UnlockFileEx(SafeFileHandle file, uint reserved, uint low, uint high, ref Overlapped overlapped);

    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool MoveFileExW(string existingFileName, string newFileName, uint flags);

    [DllImport("kernel32.dll", EntryPoint = "GetVolumePathNameW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetVolumePathNameW(string fileName, StringBuilder volumePathName, uint bufferLength);

    [StructLayout(LayoutKind.Sequential)]
    private struct AclSizeInformation { public uint AceCount; public uint AclBytesInUse; public uint AclBytesFree; }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(string objectName, int objectType, uint securityInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr securityDescriptor);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr securityDescriptor);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorOwner(IntPtr securityDescriptor, out IntPtr owner, out bool ownerDefaulted);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorDacl(IntPtr securityDescriptor, out bool daclPresent, out IntPtr dacl, out bool daclDefaulted);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetAclInformation(IntPtr acl, out AclSizeInformation aclInformation, uint aclInformationLength, uint aclInformationClass);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetAce(IntPtr acl, uint aceIndex, out IntPtr ace);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr stringSid);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static int Main(string[] args)
    {
        var rootIndex = Array.IndexOf(args, "--root");
        if (rootIndex < 0 || rootIndex + 1 >= args.Length)
        {
            Console.Error.WriteLine("ROOT_REQUIRED");
            return 2;
        }
        var normalizedRoot = NormalizeRoot(args[rootIndex + 1]);
        if (normalizedRoot is null)
        {
            Console.Error.WriteLine("INVALID_ROOT");
            return 2;
        }
        _root = normalizedRoot;
        using var input = Console.OpenStandardInput();
        using var output = Console.OpenStandardOutput();
        try
        {
            while (_running)
            {
                var header = new byte[4];
                if (!ReadExactly(input, header, 4)) break;
                var length = (header[0] << 24) | (header[1] << 16) | (header[2] << 8) | header[3];
                if (length < 1 || length > MaxRequestBytes) break;
                var body = new byte[length];
                if (!ReadExactly(input, body, length)) break;
                var response = Handle(body);
                var encoded = JsonSerializer.SerializeToUtf8Bytes(response);
                if (encoded.Length > MaxResponseBytes) encoded = JsonSerializer.SerializeToUtf8Bytes(Error(0, "RESPONSE_TOO_LARGE"));
                var size = new byte[4];
                size[0] = (byte)((encoded.Length >> 24) & 0xff);
                size[1] = (byte)((encoded.Length >> 16) & 0xff);
                size[2] = (byte)((encoded.Length >> 8) & 0xff);
                size[3] = (byte)(encoded.Length & 0xff);
                output.Write(size, 0, 4);
                output.Write(encoded, 0, encoded.Length);
                output.Flush();
            }
        }
        finally
        {
            ReleaseWriterLock();
            foreach (var handle in Handles.Values) handle.Dispose();
            Handles.Clear();
        }
        return 0;
    }

    private static Dictionary<string, object?> Handle(byte[] body)
    {
        var id = 0;
        try
        {
            using var document = JsonDocument.Parse(body);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("id", out var idElement) || !idElement.TryGetInt32(out id)) return Error(0, "INVALID_REQUEST");
            if (!root.TryGetProperty("v", out var version) || version.ValueKind != JsonValueKind.Number || version.GetInt32() != 1) return Error(id, "UNSUPPORTED_VERSION");
            if (!root.TryGetProperty("op", out var opElement) || opElement.ValueKind != JsonValueKind.String) return Error(id, "INVALID_REQUEST");
            return opElement.GetString() switch
            {
                "hello" => Ok(id, new Dictionary<string, object?>
                {
                    ["protocol"] = Protocol,
                    ["osBuild"] = $"{Environment.OSVersion.Version.Major}.{Environment.OSVersion.Version.Minor}.{Environment.OSVersion.Version.Build}",
                    ["primitives"] = new Dictionary<string, object?>
                    {
                        ["lockFileEx"] = true,
                        ["createFileW"] = true,
                        ["flushFileBuffers"] = true,
                        ["moveFileExW"] = true,
                        ["writeThrough"] = true,
                        ["noReplace"] = true,
                    },
                }),
                "probe" => Probe(id, root),
                "acl" => Acl(id, root),
                "lock" => Lock(id, root),
                "unlock" => Unlock(id),
                "open" => Open(id, root),
                "write" => Write(id, root),
                "flush" => Flush(id, root),
                "close" => CloseHandleOp(id, root),
                "publish" => Publish(id, root),
                "read" => Read(id, root),
                "list" => List(id, root),
                "stat" => Stat(id, root),
                "remove" => Remove(id, root),
                "shutdown" => Shutdown(id),
                _ => Error(id, "UNSUPPORTED_OPERATION"),
            };
        }
        catch (JsonException) { return Error(id, "INVALID_JSON"); }
        catch (Exception) { return Error(id, "HOST_FAILURE"); }
    }

    private static Dictionary<string, object?> Probe(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        var full = path;
        var driveRoot = Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(driveRoot)) return Error(id, "INVALID_PATH");
        var drive = new DriveInfo(driveRoot);
        return Ok(id, new Dictionary<string, object?>
        {
            ["protocol"] = Protocol,
            ["osBuild"] = $"{Environment.OSVersion.Version.Major}.{Environment.OSVersion.Version.Minor}.{Environment.OSVersion.Version.Build}",
            ["filesystem"] = drive.DriveFormat,
            ["driveType"] = drive.DriveType.ToString(),
            ["volume"] = HashVolume(drive.Name),
            ["primitives"] = new Dictionary<string, object?>
            {
                ["lockFileEx"] = true,
                ["createFileW"] = true,
                ["flushFileBuffers"] = true,
                ["moveFileExW"] = true,
                ["writeThrough"] = true,
                ["noReplace"] = true,
            },
        });
    }

    private static Dictionary<string, object?> Acl(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        if (!Directory.Exists(path)) return Error(id, "MISSING_DIRECTORY");
        var check = VerifyOwnerAcl(path);
        return Ok(id, new Dictionary<string, object?>
        {
            ["ownerAclVerified"] = check.Verified,
            ["owner"] = check.Owner ?? "",
            ["reason"] = check.Reason,
        });
    }

    private readonly record struct AclCheck(bool Verified, string? Owner, string Reason);

    /// <summary>Owner must be the current user and every write-granting ACE must be limited to
    /// the owner or an allowlisted OS principal. A null/absent DACL is never access authority.</summary>
    private static AclCheck VerifyOwnerAcl(string path)
    {
        IntPtr sd = IntPtr.Zero, ownerSid = IntPtr.Zero, dacl = IntPtr.Zero, ownerString = IntPtr.Zero;
        SafeFileHandle? handle = null;
        try
        {
            // Reject redirected ancestors first; then read the DACL from an opened directory
            // handle (never from a path that could be swapped between check and use).
            var directory = path;
            for (int depth = 0; depth < 64 && directory is not null; depth++)
            {
                if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) return new(false, null, "ANCESTOR_REDIRECTED");
                directory = Path.GetDirectoryName(directory);
            }
            handle = CreateFileW(path, 0x00020000 | 0x80, FileShareRead | FileShareWrite | FileShareDelete, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
            if (handle.IsInvalid) return new(false, null, "ACL_OPEN_FAILED");
            if (GetSecurityInfo(handle, 1, 0x1 | 0x4, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sd) != 0 || sd == IntPtr.Zero) return new(false, null, "ACL_UNREADABLE");
            if (!GetSecurityDescriptorOwner(sd, out ownerSid, out _) || ownerSid == IntPtr.Zero) return new(false, null, "OWNER_UNREADABLE");
            if (!ConvertSidToStringSidW(ownerSid, out ownerString)) return new(false, null, "OWNER_UNVERIFIABLE");
            var owner = Marshal.PtrToStringUni(ownerString) ?? "";
            var current = System.Security.Principal.WindowsIdentity.GetCurrent().User?.Value;
            if (string.IsNullOrEmpty(current) || !string.Equals(owner, current, StringComparison.OrdinalIgnoreCase)) return new(false, owner, "OWNER_MISMATCH");
            if (!GetSecurityDescriptorDacl(sd, out var present, out dacl, out _) || !present || dacl == IntPtr.Zero) return new(false, owner, "DACL_ABSENT_OR_UNREADABLE");
            if (!GetAclInformation(dacl, out var info, (uint)Marshal.SizeOf<AclSizeInformation>(), 2)) return new(false, owner, "DACL_UNREADABLE");
            if (info.AceCount == 0) return new(false, owner, "DACL_EMPTY");
            var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { owner, "S-1-5-18", "S-1-5-32-544", "S-1-5-19", "S-1-5-20" };
            // Mutating rights only. 0x1 (FILE_READ_DATA / FILE_LIST_DIRECTORY) and 0x80
            // (FILE_READ_ATTRIBUTES) are part of ordinary read/execute access and must never
            // classify a foreign principal as a write grant. Include DELETE_CHILD, DELETE,
            // WRITE_DAC and WRITE_OWNER, which are mutating even when data write is absent.
            const uint writeBits = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000;
            for (uint i = 0; i < info.AceCount; i++)
            {
                if (!GetAce(dacl, i, out var ace) || ace == IntPtr.Zero) return new(false, owner, "DACL_UNREADABLE");
                if (Marshal.ReadByte(ace, 0) != 0) continue; // only ACCESS_ALLOWED_ACE_TYPE grants access
                if (((uint)Marshal.ReadInt32(ace, 4) & writeBits) == 0) continue;
                if (!ConvertSidToStringSidW(IntPtr.Add(ace, 8), out var trusteeString)) return new(false, owner, "DACL_TRUSTEE_UNVERIFIABLE");
                try
                {
                    if (!allowed.Contains(Marshal.PtrToStringUni(trusteeString) ?? "")) return new(false, owner, "WRITE_GRANT_TO_FOREIGN_PRINCIPAL");
                }
                finally { LocalFree(trusteeString); }
            }
            return new(true, owner, "OWNER_ONLY_DACL");
        }
        catch { return new(false, null, "ACL_UNVERIFIABLE"); }
        finally
        {
            if (ownerString != IntPtr.Zero) LocalFree(ownerString);
            if (sd != IntPtr.Zero) LocalFree(sd);
            handle?.Dispose();
        }
    }

    private static Dictionary<string, object?> Lock(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        if (_writerLock is not null) return Error(id, "LOCK_ALREADY_HELD");
        var handle = CreateFileW(path, GenericRead | GenericWrite, FileShareRead | FileShareWrite | FileShareDelete, IntPtr.Zero, OpenAlways, FileAttributeNormal, IntPtr.Zero);
        if (handle.IsInvalid) return Win32Error(id);
        var overlapped = new Overlapped();
        if (!LockFileEx(handle, LockfileExclusiveLock | LockfileFailImmediately, 0, uint.MaxValue, uint.MaxValue, ref overlapped))
        {
            var code = Marshal.GetLastWin32Error();
            handle.Dispose();
            return code == ErrorLockViolation ? Error(id, "WRITER_BUSY") : Error(id, $"WIN32_ERROR_{code}");
        }
        _writerLock = handle;
        return Ok(id, new Dictionary<string, object?> { ["locked"] = true });
    }

    private static Dictionary<string, object?> Unlock(int id)
    {
        if (_writerLock is null) return Ok(id, new Dictionary<string, object?> { ["locked"] = false });
        ReleaseWriterLock();
        return Ok(id, new Dictionary<string, object?> { ["locked"] = false });
    }

    private static void ReleaseWriterLock()
    {
        if (_writerLock is null) return;
        var overlapped = new Overlapped();
        UnlockFileEx(_writerLock, 0, uint.MaxValue, uint.MaxValue, ref overlapped);
        _writerLock.Dispose();
        _writerLock = null;
    }

    private static Dictionary<string, object?> Open(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        if (Handles.Count >= MaxHandles) return Error(id, "TOO_MANY_HANDLES");
        var handle = CreateFileW(path, GenericWrite, 0, IntPtr.Zero, CreateNew, FileAttributeNormal | FileFlagWriteThrough, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            var code = Marshal.GetLastWin32Error();
            return code is ErrorFileExists or ErrorAlreadyExists ? Error(id, "EXISTS") : Error(id, $"WIN32_ERROR_{code}");
        }
        var handleId = _nextHandle++;
        Handles[handleId] = handle;
        return Ok(id, new Dictionary<string, object?> { ["handle"] = handleId });
    }

    private static Dictionary<string, object?> Write(int id, JsonElement root)
    {
        if (!TryHandle(root, out var handle) || !root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.String) return Error(id, "INVALID_REQUEST");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(data.GetString() ?? ""); }
        catch (FormatException) { return Error(id, "INVALID_BASE64"); }
        if (bytes.Length < 1 || bytes.Length > MaxReadBytes) return Error(id, "INVALID_SIZE");
        var offset = 0;
        while (offset < bytes.Length)
        {
            if (!WriteFile(handle!, bytes[offset..], (uint)(bytes.Length - offset), out var written, IntPtr.Zero) || written == 0) return Win32Error(id);
            offset += (int)written;
        }
        return Ok(id, new Dictionary<string, object?> { ["written"] = bytes.Length });
    }

    private static Dictionary<string, object?> Flush(int id, JsonElement root)
    {
        if (!TryHandle(root, out var handle)) return Error(id, "INVALID_REQUEST");
        return FlushFileBuffers(handle!) ? Ok(id, new Dictionary<string, object?> { ["flushed"] = true }) : Win32Error(id);
    }

    private static Dictionary<string, object?> CloseHandleOp(int id, JsonElement root)
    {
        if (!TryHandleId(root, out var handleId)) return Error(id, "INVALID_REQUEST");
        if (!Handles.Remove(handleId, out var handle)) return Error(id, "UNKNOWN_HANDLE");
        handle.Dispose();
        return Ok(id, new Dictionary<string, object?> { ["closed"] = true });
    }

    private static Dictionary<string, object?> Publish(int id, JsonElement root)
    {
        var temp = SafePath(root, "temp");
        var final = SafePath(root, "final");
        if (temp is null || final is null) return Error(id, "INVALID_PATH");
        var tempDirectory = Path.GetDirectoryName(temp);
        var finalDirectory = Path.GetDirectoryName(final);
        if (tempDirectory is null || finalDirectory is null || !string.Equals(tempDirectory, finalDirectory, StringComparison.OrdinalIgnoreCase)) return Error(id, "NOT_SAME_DIRECTORY");
        if (!SameVolume(tempDirectory, finalDirectory)) return Error(id, "CROSS_VOLUME");
        try
        {
            if ((File.GetAttributes(temp) & FileAttributes.ReparsePoint) != 0) return Error(id, "INVALID_SOURCE");
        }
        catch (IOException) { return Error(id, "INVALID_SOURCE"); }
        catch (UnauthorizedAccessException) { return Error(id, "INVALID_SOURCE"); }
        // No MOVEFILE_REPLACE_EXISTING (0x1) and no MOVEFILE_COPY_ALLOWED (0x2): an
        // existing destination is an explicit collision, never an overwrite.
        if (MoveFileExW(temp, final, MovefileWriteThrough)) return Ok(id, new Dictionary<string, object?> { ["published"] = true });
        var code = Marshal.GetLastWin32Error();
        return code is ErrorAlreadyExists or ErrorFileExists ? Error(id, "EXISTS") : Error(id, $"WIN32_ERROR_{code}");
    }

    private static Dictionary<string, object?> Read(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        if (!root.TryGetProperty("max", out var maxElement) || !maxElement.TryGetInt32(out var max) || max < 1 || max > MaxReadBytes) return Error(id, "INVALID_SIZE");
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) != 0) return Error(id, "UNSAFE_FILE");
            var info = new FileInfo(path);
            if (!info.Exists || info.Length < 1 || info.Length > max) return Error(id, "UNSAFE_FILE");
            var bytes = File.ReadAllBytes(path);
            if (bytes.Length < 1 || bytes.Length > max) return Error(id, "UNSAFE_FILE");
            return Ok(id, new Dictionary<string, object?> { ["data"] = Convert.ToBase64String(bytes), ["size"] = bytes.Length });
        }
        catch (IOException) { return Error(id, "UNSAFE_FILE"); }
        catch (UnauthorizedAccessException) { return Error(id, "UNSAFE_FILE"); }
    }

    private static Dictionary<string, object?> List(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.Directory) == 0 || (attributes & FileAttributes.ReparsePoint) != 0) return Error(id, "UNSAFE_DIRECTORY");
            var entries = new List<Dictionary<string, object?>>();
            foreach (var entry in Directory.EnumerateFileSystemEntries(path))
            {
                var entryAttributes = File.GetAttributes(entry);
                var kind = (entryAttributes & FileAttributes.ReparsePoint) != 0 ? "symlink"
                    : (entryAttributes & FileAttributes.Directory) != 0 ? "directory"
                    : "file";
                var size = kind == "file" ? new FileInfo(entry).Length : 0;
                entries.Add(new Dictionary<string, object?> { ["name"] = Path.GetFileName(entry), ["kind"] = kind, ["size"] = size });
                if (entries.Count > 4096) return Error(id, "DIRECTORY_TOO_LARGE");
            }
            return Ok(id, new Dictionary<string, object?> { ["entries"] = entries });
        }
        catch (DirectoryNotFoundException) { return Error(id, "MISSING_DIRECTORY"); }
        catch (IOException) { return Error(id, "UNSAFE_DIRECTORY"); }
        catch (UnauthorizedAccessException) { return Error(id, "UNSAFE_DIRECTORY"); }
    }

    private static Dictionary<string, object?> Stat(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        try
        {
            var attributes = File.GetAttributes(path);
            var kind = (attributes & FileAttributes.ReparsePoint) != 0 ? "symlink"
                : (attributes & FileAttributes.Directory) != 0 ? "directory"
                : "file";
            var info = new FileInfo(path);
            var mtime = (kind == "file" ? info.LastWriteTimeUtc : Directory.GetLastWriteTimeUtc(path)).Subtract(DateTime.UnixEpoch).TotalMilliseconds;
            return Ok(id, new Dictionary<string, object?> { ["exists"] = true, ["kind"] = kind, ["size"] = kind == "file" ? info.Length : 0, ["mtimeMs"] = (long)mtime });
        }
        catch (FileNotFoundException) { return Ok(id, new Dictionary<string, object?> { ["exists"] = false }); }
        catch (DirectoryNotFoundException) { return Ok(id, new Dictionary<string, object?> { ["exists"] = false }); }
        catch (IOException) { return Ok(id, new Dictionary<string, object?> { ["exists"] = false }); }
        catch (UnauthorizedAccessException) { return Error(id, "UNSAFE_FILE"); }
    }

    private static Dictionary<string, object?> Remove(int id, JsonElement root)
    {
        var path = SafePath(root, "path");
        if (path is null) return Error(id, "INVALID_PATH");
        try
        {
            if (File.Exists(path))
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return Error(id, "UNSAFE_FILE");
                File.Delete(path);
            }
            return Ok(id, new Dictionary<string, object?> { ["removed"] = true });
        }
        catch (IOException) { return Error(id, "REMOVE_FAILED"); }
        catch (UnauthorizedAccessException) { return Error(id, "REMOVE_FAILED"); }
    }

    private static Dictionary<string, object?> Shutdown(int id)
    {
        _running = false;
        return Ok(id, new Dictionary<string, object?> { ["shutdown"] = true });
    }

    private static bool SameVolume(string left, string right)
    {
        var leftVolume = new StringBuilder(260);
        var rightVolume = new StringBuilder(260);
        if (!GetVolumePathNameW(left, leftVolume, (uint)leftVolume.Capacity) || !GetVolumePathNameW(right, rightVolume, (uint)rightVolume.Capacity)) return false;
        return string.Equals(leftVolume.ToString(), rightVolume.ToString(), StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryHandle(JsonElement root, out SafeFileHandle? handle)
    {
        handle = null;
        if (!TryHandleId(root, out var handleId) || !Handles.TryGetValue(handleId, out var found)) return false;
        handle = found;
        return true;
    }

    private static bool TryHandleId(JsonElement root, out int handleId)
    {
        handleId = 0;
        return root.TryGetProperty("handle", out var element) && element.ValueKind == JsonValueKind.Number && element.TryGetInt32(out handleId);
    }

    private static string? SafePath(JsonElement root, string key)
    {
        if (!root.TryGetProperty(key, out var element) || element.ValueKind != JsonValueKind.String) return null;
        var value = element.GetString();
        if (string.IsNullOrEmpty(value) || value.Length > 4096 || !Path.IsPathFullyQualified(value)) return null;
        string full;
        try { full = Path.GetFullPath(value); }
        catch (Exception) { return null; }
        if (!string.Equals(full, value, StringComparison.OrdinalIgnoreCase)) return null;
        // A root supplied by the owner is mandatory for containment; without one the host is a
        // primitive-test transport only (the production client always supplies the store root).
        if (_root is not null && !IsUnderRoot(full)) return null;
        try
        {
            if (File.Exists(full) || Directory.Exists(full))
            {
                if ((File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) return null;
                var directory = Directory.Exists(full) ? full : Path.GetDirectoryName(full);
                if (directory is not null && Directory.Exists(directory) && (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) return null;
            }
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        return full;
    }

    private static string? NormalizeRoot(string path)
    {
        if (string.IsNullOrEmpty(path) || path.Length > 4096 || !Path.IsPathFullyQualified(path)) return null;
        try
        {
            var full = Path.GetFullPath(path);
            if (!string.Equals(full, path, StringComparison.OrdinalIgnoreCase)) return null;
            if (!Directory.Exists(full) || (File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) return null;
            return full.TrimEnd('\\');
        }
        catch (Exception) { return null; }
    }

    private static bool IsUnderRoot(string full)
    {
        if (_root is null) return false;
        return string.Equals(full, _root, StringComparison.OrdinalIgnoreCase) ||
            full.StartsWith(_root + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static string HashVolume(string name)
    {
        var bytes = System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(name.TrimEnd('\\').ToUpperInvariant()));
        return Convert.ToHexString(bytes).ToLowerInvariant()[..16];
    }

    private static Dictionary<string, object?> Ok(int id, Dictionary<string, object?> fields)
    {
        fields["v"] = 1;
        fields["id"] = id;
        fields["ok"] = true;
        return fields;
    }

    private static Dictionary<string, object?> Error(int id, string code) => new() { ["v"] = 1, ["id"] = id, ["ok"] = false, ["code"] = code };

    private static Dictionary<string, object?> Win32Error(int id) => Error(id, $"WIN32_ERROR_{Marshal.GetLastWin32Error()}");

    private static bool ReadExactly(Stream stream, byte[] buffer, int count)
    {
        var offset = 0;
        while (offset < count)
        {
            var read = stream.Read(buffer, offset, count - offset);
            if (read < 1) return false;
            offset += read;
        }
        return true;
    }
}
