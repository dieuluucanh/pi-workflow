#!/usr/bin/env node
/**
 * Human-executed zero-setup smoke checklist for AppPilot.
 *
 * This script is intentionally inert: it performs NO desktop access, screen capture,
 * focus change, process launch, keyboard/mouse injection or native helper spawn.
 * It only prints a bounded checklist for a human using Pi normally. The human must
 * explicitly name a disposable target app and acknowledge disposable-target consent.
 * Automated execution can never inject into the real desktop through this script.
 */
const args = process.argv.slice(2);
const help = args.includes("--help") || args.includes("-h");
const json = args.includes("--json");
const consent = args.includes("--consent-disposable");
const targetArg = args.find((arg) => arg === "--target" || arg.startsWith("--target="));
let target = "";
if (targetArg === "--target") {
  const index = args.indexOf("--target");
  target = args[index + 1] ?? "";
} else if (targetArg?.startsWith("--target=")) {
  target = targetArg.slice("--target=".length);
}
const known = new Set(["--target", "--consent-disposable", "--json", "--help", "-h"]);
for (let i = 0; i < args.length; i += 1) {
  const flag = args[i].startsWith("--target=") ? "--target" : args[i];
  if (!known.has(flag)) {
    console.error(`ZERO_SETUP_SMOKE_BLOCKED: unknown argument ${JSON.stringify(String(args[i]).slice(0, 32))}; no desktop action was performed.`);
    process.exit(2);
  }
  if (flag === "--target") i += 1;
}

const USAGE = `Usage: node scripts/app-pilot-zero-setup-smoke.mjs --target <disposable-app> --consent-disposable [--json]

This is a human-run, zero-setup acceptance checklist. It NEVER touches the desktop,
never launches or injects into an app, and never substitutes for the human's own
observations. Run Pi normally (no extra setup/manifests/env flags), then follow the
printed checklist in a disposable target app you are willing to let AppPilot drive.`;

if (help) {
  console.log(USAGE);
  process.exit(0);
}

// Refuse common non-disposable/system/self targets; explicit disposable selection only.
const SYSTEM_TARGETS = new Set(["explorer", "pi", "pi-agent", "terminal", "windows-terminal", "cmd", "powershell", "pwsh", "settings", "systemsettings", "control", "taskmgr", "regedit", "desktop"]);
const normalized = target.trim().toLowerCase().replace(/\.exe$/u, "");
if (!target || target.length > 64 || /[\u0000-\u001f\u007f]/u.test(target) || SYSTEM_TARGETS.has(normalized)) {
  console.error("ZERO_SETUP_SMOKE_BLOCKED: pass an explicit bounded disposable app with --target <app> (for example --target notepad-fixture); system/self/empty targets are refused. No desktop action was performed.");
  process.exit(2);
}
if (!consent) {
  console.error("ZERO_SETUP_SMOKE_BLOCKED: disposable-target consent is required; re-run with --consent-disposable only if you are willing to let AppPilot run its bounded prompts against the disposable target. No desktop action was performed.");
  process.exit(2);
}

const items = [
  {
    id: "background-uia",
    mode: "background-uia",
    title: "Background UIA: observe + literal setText without taking the desktop",
    steps: [
      `Open the disposable target (${target}) and leave Pi focused/usable.`,
      "In Pi, ask: \"Observe the disposable target and set literal text into an empty field.\" Approve target/scope consent only.",
      "Verify observe returns a semantic viewId/node ids, setText reports verified/background-uia, and the target's empty editor receives the exact token once.",
      "While the action runs, type/move in an unrelated window: operator input must keep working and the target must not jump to the foreground.",
    ],
    pass: "Background observe/setText succeeds with zero foreground takeover and no duplicate token.",
  },
  {
    id: "foreground-decline",
    mode: "foreground-takeover",
    title: "Foreground takeover: decline performs zero focus/input",
    steps: [
      "Ask Pi to type or click in the disposable target; when the foreground takeover approval appears, choose Decline.",
      "Verify the refusal is FOREGROUND_APPROVAL_DENIED / delivery none and the target did not receive focus, keyboard or pointer input.",
    ],
    pass: "Decline refuses with zero focus/focus-steal/input.",
  },
  {
    id: "foreground-takeover",
    mode: "foreground-takeover",
    title: "Foreground takeover: approve, bounded input, visible busy state and Stop",
    steps: [
      "Ask Pi to type a unique token and then click a safe control in the disposable target. Approve the foreground disclosure.",
      "Verify the disclosure names the app/window, real foreground keyboard/mouse, action/duration budget, busy indicator and all Stop channels.",
      "Verify the token/click lands only in the target, the visible busy indicator appears, and app_pilot_stop (or /app-pilot stop or Ctrl+Alt+Pause) stops immediately and releases held input.",
      "Verify the target remains usable after Stop and no action is replayed.",
    ],
    pass: "Approved takeover is bounded, clearly disclosed, stoppable and leaves no stranded input.",
  },
  {
    id: "vision-capture",
    mode: "vision (when active model accepts images)",
    title: "Vision/capture: masked evidence, no pixels in tool output, bounded description",
    steps: [
      "With an image-capable active model, ask Pi to capture the disposable target and describe a safe canvas/control area.",
      "Verify capture returns an opaque visual viewId/captureId only (no pixels in tool output/history), password/title regions are masked, and describe returns bounded advisory text.",
      "Verify a text-only model refuses capture/describe with VISION_MODEL_TEXT_ONLY while background UIA observe/setText still works.",
    ],
    pass: "Capture/describe is consented, masked, bounded and honest for text-only models.",
  },
  {
    id: "modal-refusal",
    mode: "refusal",
    title: "Modal/protected/elevated refusal stays honest",
    steps: [
      "Open a modal dialog in the disposable target (or run against a protected/elevated/unsupported target) and request an action.",
      "Verify AppPilot refuses with a bounded code (for example UNAPPROVED_MODAL_OR_WINDOW, PROTECTED_CONTENT, ELEVATED_PROCESS_BLOCKED) and performs zero mutation.",
    ],
    pass: "Ambiguous or protected surfaces refuse without guessing or bypassing.",
  },
  {
    id: "stale-target-reobserve",
    mode: "recovery",
    title: "Target replacement / DPI / modal change requires fresh re-observe",
    steps: [
      "Observe the disposable target, then close/reopen it or move it to another monitor/DPI or open a modal before acting on the old viewId.",
      "Verify AppPilot refuses the stale view with REFRESH_REQUIRED / WINDOW_GEOMETRY_CHANGED / UNAPPROVED_MODAL_OR_WINDOW and never retargets.",
      "Re-observe and verify the next action binds the fresh view.",
    ],
    pass: "Changed state always refuses stale views and never auto-retargets.",
  },
  {
    id: "stop-reload-recovery",
    mode: "recovery",
    title: "Stop, cancel, /reload and helper recovery preserve one terminal result",
    steps: [
      "Start a multi-step or long action, then call app_pilot_stop (and separately cancel or /reload) mid-flight.",
      "Verify authority is revoked, queued work does not run, cleanup status is accurate (clean or uncertain), and no uncertain effect is replayed.",
      "Verify the disposable target is usable afterwards and no stuck modifier/mouse button remains held.",
    ],
    pass: "Stop/cancel/reload recover cleanly with one terminal result and no replay.",
  },
  {
    id: "refusal-zero-setup",
    mode: "policy",
    title: "Zero setup and default refusals require no manifests/env flags",
    steps: [
      "In a fresh/normal Pi profile with no extra setup files or env flags, check app_pilot_status and app_pilot_select_target.",
      "Verify no manual config/manifests/env flags were needed, unsupported/uncertain actions refuse, and no simulated fixture is presented as real desktop evidence.",
    ],
    pass: "Normal Pi usage reaches the product flow with no setup and honest refusals.",
  },
];

if (json) {
  console.log(JSON.stringify({ version: 1, disposableTarget: target, consent: true, performedDesktopAccess: false, injection: "none", boundedItems: items.length, items }, null, 2));
  process.exit(0);
}

console.log("AppPilot zero-setup human smoke checklist");
console.log(`Disposable target: ${target}`);
console.log("Safety: this script performed no desktop access, capture, focus, process launch or input injection. Mark each box yourself only after observing the result in Pi.");
console.log("Run Pi normally; no manifests, env flags or manual worker setup are required.");
console.log("");
for (const item of items) {
  console.log(`[ ] ${item.id} — ${item.title}`);
  for (const step of item.steps) console.log(`      - ${step}`);
  console.log(`      PASS MEANS: ${item.pass}`);
}
console.log(`\nBounded checklist: ${items.length} items. Record pass/fail for each and any bounded refusal code you observed.`);
