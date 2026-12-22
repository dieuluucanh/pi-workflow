using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;
using AppPilot.Helper;

namespace AppPilot.Observation.Tests;

/// <summary>
/// M3 EnableWindow/UIA-provider evaluation. The offline source policy assertions run in
/// every Observation.Tests invocation. The live fixture mode is explicitly opt-in and is
/// never run by the default suites or with APP_PILOT_LIVE_UI_CONSENT unset:
///   Observation.Tests --reservation-provider-fixture &lt;Fixture.App.exe&gt;
/// It launches the cooperative fixture, disables its top-level window with EnableWindow,
/// and observes whether each UIA provider pattern still works. The resulting verdict must
/// select the provider-preserving shield (at least one pattern blocked) before production
/// uses that policy.
/// </summary>
internal static class ReservationProviderFixtureTests
{
    internal static void AssertPolicySource()
    {
        string helper = Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "AppPilot.Helper");
        string watchdog = File.ReadAllText(Path.Combine(helper, "ReservationWatchdog.cs"));
        string exclusion = File.ReadAllText(Path.Combine(helper, "ReservationExclusion.cs"));
        string baseline = File.ReadAllText(Path.Combine(helper, "InputBaseline.cs"));
        string combined = watchdog + "\n" + exclusion;
        string executableSource = System.Text.RegularExpressions.Regex.Replace(combined, @"/\*.*?\*/|//[^\r\n]*", "", System.Text.RegularExpressions.RegexOptions.Singleline);
        if (System.Text.RegularExpressions.Regex.IsMatch(executableSource, @"(?<![A-Za-z0-9_])EnableWindow\s*\(") || executableSource.Contains("extern bool EnableWindow", StringComparison.Ordinal))
            throw new Exception("reservation exclusion source must not call EnableWindow");
        foreach (string pattern in ReservationExclusionPolicy.ProviderPatterns)
            if (!combined.Contains(pattern, StringComparison.Ordinal)) throw new Exception($"reservation policy source missing provider pattern {pattern}");
        foreach (string required in new[]
        {
            "provider-preserving-shield", "EnableWindowPreservesProvider", "RequiresProviderPreservingExclusion",
            "target-shield", "ttlMs", "routeMode", "targetIdentity", "environmentId", "generation", "taskId", "attemptId",
            "EXPIRED_RESTORED", "EXPIRY_RESTORE_UNCERTAIN", "RELEASE_UNCERTAIN", "RELEASED_TARGET_REPLACED", "FENCE_RESTORE_UNCERTAIN", "RESTORE_UNCERTAIN",
        })
        {
            if (!combined.Contains(required, StringComparison.Ordinal)) throw new Exception($"reservation source missing {required}");
        }
        foreach (string required in new[]
        {
            "SetWindowsHookEx", "SetWinEventHook", "CreateWindowExW", "WsExNoActivate", "WsExTransparent", "WsExToolWindow",
            "GuardianDesktopUi", "GuardianShieldPolicy.IsShieldBypassKey", "GwOwner", "GaRootOwner", "GetWindowThreadProcessId",
            "StopRequested", "EmergencyStop", "IsWindowEnabled", "Stopwatch", "provider-preserving-shield"
        })
            if (!combined.Contains(required, StringComparison.Ordinal)) throw new Exception($"reservation exclusion source missing {required}");
        if (!baseline.Contains("IsShieldBypassKey", StringComparison.Ordinal)) throw new Exception("shield bypass policy missing emergency chord");
        if (exclusion.Contains("Process.GetProcessesByName", StringComparison.Ordinal)) throw new Exception("exclusion must not filter by broad process name");
        if (exclusion.Contains("Thread.Sleep(1000", StringComparison.Ordinal)) throw new Exception("exclusion must not poll globally for idle");
        Console.WriteLine("PASS: reservation exclusion source policy: provider-preserving shield, exact identity/owned surfaces, emergency stop, no EnableWindow call");
    }

    [DllImport("user32.dll", SetLastError = true)] private static extern bool EnableWindow(IntPtr hWnd, bool enable);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);

    internal static int RunProviderFixture(string fixtureExe)
    {
        if (!OperatingSystem.IsWindows()) { Console.Error.WriteLine("SKIP: Windows-only EnableWindow/UIA provider fixture"); return 0; }
        if (!File.Exists(fixtureExe)) { Console.Error.WriteLine("Usage: Observation.Tests --reservation-provider-fixture <Fixture.App.exe>"); return 2; }
        Process? fixture = null;
        var results = new Dictionary<string, bool>();
        try
        {
            fixture = Process.Start(new ProcessStartInfo(fixtureExe, "--cooperative --no-sensitive") { UseShellExecute = false }) ?? throw new Exception("fixture failed to start");
            IntPtr hwnd = IntPtr.Zero;
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (DateTime.UtcNow < deadline)
            {
                fixture.Refresh();
                if (fixture.HasExited) throw new Exception($"fixture exited before window was ready (exit {fixture.ExitCode})");
                hwnd = fixture.MainWindowHandle;
                if (hwnd != IntPtr.Zero) break;
                Thread.Sleep(50);
            }
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) throw new Exception("fixture main window was not found");
            var root = AutomationElement.FromHandle(hwnd);
            AutomationElement Find(ControlType type, string name) =>
                root.FindFirst(TreeScope.Descendants, new AndCondition(
                    new PropertyCondition(AutomationElement.ControlTypeProperty, type),
                    new PropertyCondition(AutomationElement.NameProperty, name)))
                ?? throw new Exception($"fixture control not found: {type.ProgrammaticName}/{name}");
            var valueControl = Find(ControlType.Edit, "Fixture single line");
            var invokeControl = Find(ControlType.Button, "Fixture button");
            var toggleControl = Find(ControlType.CheckBox, "Fixture checkbox");
            var selectControl = Find(ControlType.RadioButton, "Fixture option A");
            var expandControl = Find(ControlType.ComboBox, "Fixture combo");
            var scrollControl = Find(ControlType.List, "Fixture list");
            bool beforeEnabled = !EnableWindow(hwnd, false);
            _ = beforeEnabled;
            try
            {
                if (IsWindowEnabled(hwnd)) throw new Exception("fixture window did not disable");
                Thread.Sleep(150);
                results["ValuePattern"] = Probe(() =>
                {
                    if (!valueControl.TryGetCurrentPattern(ValuePattern.Pattern, out object pattern)) return false;
                    var value = (ValuePattern)pattern;
                    value.SetValue("provider-probe");
                    return value.Current.Value == "provider-probe";
                });
                results["InvokePattern"] = Probe(() =>
                {
                    if (!invokeControl.TryGetCurrentPattern(InvokePattern.Pattern, out object pattern)) return false;
                    ((InvokePattern)pattern).Invoke();
                    return true;
                });
                results["TogglePattern"] = Probe(() =>
                {
                    if (!toggleControl.TryGetCurrentPattern(TogglePattern.Pattern, out object pattern)) return false;
                    var toggle = (TogglePattern)pattern;
                    var before = toggle.Current.ToggleState;
                    toggle.Toggle();
                    Thread.Sleep(100);
                    return toggle.Current.ToggleState != before;
                });
                results["SelectionItemPattern"] = Probe(() =>
                {
                    if (!selectControl.TryGetCurrentPattern(SelectionItemPattern.Pattern, out object pattern)) return false;
                    var selection = (SelectionItemPattern)pattern;
                    selection.Select();
                    Thread.Sleep(100);
                    return selection.Current.IsSelected;
                });
                results["ExpandCollapsePattern"] = Probe(() =>
                {
                    if (!expandControl.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out object pattern)) return false;
                    var expand = (ExpandCollapsePattern)pattern;
                    expand.Expand();
                    Thread.Sleep(100);
                    return expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded;
                });
                results["ScrollPattern"] = Probe(() =>
                {
                    if (!scrollControl.TryGetCurrentPattern(ScrollPattern.Pattern, out object pattern)) return false;
                    var scroll = (ScrollPattern)pattern;
                    double before = scroll.Current.VerticalScrollPercent;
                    scroll.SetScrollPercent(50, -1);
                    Thread.Sleep(100);
                    return Math.Abs(scroll.Current.VerticalScrollPercent - before) > 0.001;
                });
            }
            finally
            {
                EnableWindow(hwnd, true);
            }
            foreach (string pattern in ReservationExclusionPolicy.ProviderPatterns)
                if (!results.ContainsKey(pattern)) results[pattern] = false;
            var verdict = ReservationExclusionPolicy.EvaluateEnableWindow(results);
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                fixtureProviderEvaluation = true,
                enableWindowPreservesProvider = verdict.PreservesProvider,
                blockedPatterns = verdict.BlockedPatterns,
                selectedExclusionMethod = ReservationExclusionPolicy.SelectExclusionMethod(verdict),
                results,
            }));
            if (verdict.PreservesProvider) throw new Exception("EnableWindow did not block any tested UIA pattern; re-evaluate the provider-preserving policy");
            if (ReservationExclusionPolicy.EnableWindowPreservesProvider) throw new Exception("compiled policy disagrees with fixture evaluation");
            Console.WriteLine("PASS: EnableWindow disables at least one UIA provider pattern; provider-preserving shield is required");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"FAIL: reservation provider fixture: {ex.Message}");
            return 1;
        }
        finally
        {
            if (fixture is { HasExited: false }) { try { fixture.Kill(entireProcessTree: true); fixture.WaitForExit(); } catch { } }
        }
    }

    private static bool Probe(Func<bool> operation)
    {
        try { return operation(); }
        catch { return false; }
    }

    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hWnd);
}
