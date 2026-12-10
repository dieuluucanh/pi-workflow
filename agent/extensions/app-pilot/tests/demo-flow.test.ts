/**
 * Deterministic acceptance skeleton for the 04:19 demo session
 * `01a25e2d-1bb5-7231-9a32-de36478981e2`.
 *
 * Baseline observed in that session:
 *   - the model refused to launch Notepad ("I can't launch Notepad from here");
 *   - `app_pilot_select_target` opened a PID/HWND picker because the model could not name the app;
 *   - `app_pilot_plan` refused `INCOMPATIBLE_CONTRACT_VERSION`, then `PLAN_FIELD_UNKNOWN: goal`;
 *   - `app_pilot_status` reported
 *     `JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY` and the model stopped before input.
 *
 * The cases start skipped. Later rows replace the skips with fake launch/identity/process and
 * win32 journal ports; no real app, helper, provider or desktop is touched here.
 */
import test from "node:test";

test("app_pilot_launch opens one catalog app and binds its unique window without a picker", { skip: "filled in by the launch rows" }, async () => {
  // Expected: one post-binding confirmation, no ctx.ui.select, one target grant, planTemplate.
});

test("app_pilot_select_target({app}) attaches an already-running app without the PID picker", { skip: "filled in by the app-directed selection row" }, async () => {
  // Expected: aliases resolve notepad/vscode/paint to the existing appId; no ui.select.
});

test("a beta win32 journal reports no hard blocker and allows an effect after admission", { skip: "filled in by the journal-status row" }, async () => {
  // Expected: qualified:false (durability), betaEffects:true, blocker:null,
  // effectDecision allowed with JOURNAL_BETA_UNQUALIFIED_EFFECT after admitIntent proves the ACL.
});

test("an already-running single-instance launch refuses and the select fallback attaches", { skip: "filled in by the launch/single-instance rows" }, async () => {
  // Expected: LAUNCH_WINDOW_NOT_UNIQUE or LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE,
  // then app_pilot_select_target({app}) attaches the existing window without a launch retry.
});
