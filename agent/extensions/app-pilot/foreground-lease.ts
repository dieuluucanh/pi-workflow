/**
 * Explicit, task-scoped foreground-takeover lease.
 *
 * Foreground takeover means AppPilot drives the real Windows foreground keyboard and
 * pointer for the duration of the lease. It is never implicit: the human confirms a
 * disclosure naming the target app/window, the real foreground input, the bounded
 * action/duration budget, the visible busy state and the independent Stop channels.
 * The lease is bound to the approved target identity and expires; every dispatch
 * revalidates it and consumes one budget unit immediately before native input.
 */
import { HUMAN_INPUT_ACTIONS } from "./input.ts";

export const FOREGROUND_TAKEOVER_VERSION = 1 as const;
export const FOREGROUND_TAKEOVER_MODE = "foreground-takeover" as const;
export const FOREGROUND_TAKEOVER_DEFAULT_MAX_ACTIONS = 20;
export const FOREGROUND_TAKEOVER_MAX_ACTIONS = 200;
export const FOREGROUND_TAKEOVER_MAX_DURATION_MS = 5 * 60_000;
export const FOREGROUND_TAKEOVER_STOP_CHANNELS = Object.freeze(["app_pilot_stop", "/app-pilot stop", "Ctrl+Alt+Pause emergency hotkey"] as const);
export const FOREGROUND_TAKEOVER_BUSY_INDICATOR = "visible tray indicator: AppPilot owns desktop input — Ctrl+Alt+Pause to stop" as const;
export const FOREGROUND_TAKEOVER_DISCLOSURE_TEXT = "AppPilot will use the real foreground Windows keyboard and mouse for this approved scope; the operator cannot use keyboard/mouse normally during the takeover interval. A visible busy/takeover indicator is shown outside the target while the lease is active, and Stop is available through app_pilot_stop, /app-pilot stop and the Ctrl+Alt+Pause emergency hotkey." as const;

/** Native human-path actions that physically take the foreground input desktop. */
export const FOREGROUND_INPUT_OPERATIONS: readonly string[] = Object.freeze([...HUMAN_INPUT_ACTIONS]);

export type ForegroundTakeoverScope = Readonly<{
  version: typeof FOREGROUND_TAKEOVER_VERSION;
  mode: typeof FOREGROUND_TAKEOVER_MODE;
  appId: string;
  processId: number;
  processStartTime: string;
  windowHandle: string;
  operations: readonly string[];
  maxActions: number;
  approvedAt: number;
  expiresAt: number;
  visibleBusyIndicator: true;
  exclusiveForegroundInput: true;
  stopChannels: readonly string[];
}>;

const FIELD = /^[A-Za-z0-9_.:+/-]{1,160}$/u;
const TICKS = /^(0|[1-9][0-9]{0,19})$/u;
const HWND = /^(0|[1-9][0-9]{0,19})$/u;

const isForegroundOperation = (operation: unknown): operation is string =>
  typeof operation === "string" && (FOREGROUND_INPUT_OPERATIONS as readonly string[]).includes(operation);

export function foregroundOperationsIn(operations: readonly unknown[]): readonly string[] {
  if (!Array.isArray(operations)) return Object.freeze([]);
  const seen = new Set<string>();
  for (const operation of operations) if (isForegroundOperation(operation)) seen.add(operation);
  return Object.freeze([...seen].sort());
}

export type ForegroundTakeoverScopeInput = Readonly<{
  appId: string;
  processId: number;
  processStartTime: number | string;
  windowHandle?: string;
  operations: readonly string[];
  maxActions?: number;
  approvedAt: number;
  expiresAt: number;
}>;

/**
 * Build one validated lease scope. Missing/invalid identity, an empty or non-foreground
 * operation set, or an unbounded budget/duration returns undefined (fail closed).
 */
export function createForegroundTakeoverScope(input: ForegroundTakeoverScopeInput): ForegroundTakeoverScope | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (typeof input.appId !== "string" || !FIELD.test(input.appId)) return undefined;
  if (!Number.isSafeInteger(input.processId) || input.processId <= 0) return undefined;
  const processStartTime = String(input.processStartTime);
  if (!TICKS.test(processStartTime)) return undefined;
  const windowHandle = input.windowHandle === undefined ? "0" : String(input.windowHandle);
  if (!HWND.test(windowHandle)) return undefined;
  const operations = foregroundOperationsIn(input.operations ?? []);
  if (operations.length === 0) return undefined;
  const maxActions = input.maxActions ?? FOREGROUND_TAKEOVER_DEFAULT_MAX_ACTIONS;
  if (!Number.isSafeInteger(maxActions) || maxActions < 1 || maxActions > FOREGROUND_TAKEOVER_MAX_ACTIONS) return undefined;
  if (!Number.isFinite(input.approvedAt) || !Number.isFinite(input.expiresAt) || input.approvedAt < 0) return undefined;
  if (input.expiresAt <= input.approvedAt || input.expiresAt - input.approvedAt > FOREGROUND_TAKEOVER_MAX_DURATION_MS) return undefined;
  return Object.freeze({
    version: FOREGROUND_TAKEOVER_VERSION,
    mode: FOREGROUND_TAKEOVER_MODE,
    appId: input.appId,
    processId: input.processId,
    processStartTime,
    windowHandle,
    operations: Object.freeze([...operations]),
    maxActions,
    approvedAt: input.approvedAt,
    expiresAt: input.expiresAt,
    visibleBusyIndicator: true as const,
    exclusiveForegroundInput: true as const,
    stopChannels: FOREGROUND_TAKEOVER_STOP_CHANNELS,
  });
}

/** Validate a serialized/untrusted lease scope; every field is exact and closed. */
export function validateForegroundTakeoverScope(value: unknown): ForegroundTakeoverScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const expectedKeys = ["version", "mode", "appId", "processId", "processStartTime", "windowHandle", "operations", "maxActions", "approvedAt", "expiresAt", "visibleBusyIndicator", "exclusiveForegroundInput", "stopChannels"];
  if (Object.keys(record).some((key) => !expectedKeys.includes(key)) || Object.keys(record).length !== expectedKeys.length) return undefined;
  if (record.version !== FOREGROUND_TAKEOVER_VERSION || record.mode !== FOREGROUND_TAKEOVER_MODE) return undefined;
  if (record.visibleBusyIndicator !== true || record.exclusiveForegroundInput !== true) return undefined;
  if (!Array.isArray(record.operations) || record.operations.length === 0 || record.operations.some((item) => !isForegroundOperation(item))) return undefined;
  if (!Array.isArray(record.stopChannels) || record.stopChannels.length !== FOREGROUND_TAKEOVER_STOP_CHANNELS.length || record.stopChannels.some((item, index) => item !== FOREGROUND_TAKEOVER_STOP_CHANNELS[index])) return undefined;
  return createForegroundTakeoverScope({
    appId: record.appId as string,
    processId: record.processId as number,
    processStartTime: record.processStartTime as string,
    windowHandle: record.windowHandle as string,
    operations: record.operations as string[],
    maxActions: record.maxActions as number,
    approvedAt: record.approvedAt as number,
    expiresAt: record.expiresAt as number,
  });
}

/** True when the lease is internally valid, not expired and covers the exact target identity. */
export function foregroundLeaseLive(
  lease: ForegroundTakeoverScope | undefined,
  expected: Readonly<{ appId: string; processId: number; processStartTime: number | string }> | undefined,
  now = Date.now(),
): boolean {
  if (!lease || !expected) return false;
  if (lease.expiresAt <= now) return false;
  if (lease.appId !== expected.appId || lease.processId !== expected.processId) return false;
  if (lease.processStartTime !== String(expected.processStartTime)) return false;
  return true;
}

/** Human-facing disclosure for the normal Pi confirmation prompt. */
export function foregroundTakeoverMessage(input: Readonly<{
  appId: string;
  windowHandle?: string;
  operations: readonly string[];
  maxActions: number;
  approvedAt: number;
  expiresAt: number;
}>): string {
  const minutes = Math.max(1, Math.ceil((input.expiresAt - input.approvedAt) / 60_000));
  return [
    FOREGROUND_TAKEOVER_DISCLOSURE_TEXT,
    `Target app: ${input.appId}`,
    `Target window: ${input.windowHandle && input.windowHandle !== "0" ? `HWND ${input.windowHandle}` : "the approved target window"}`,
    `Approved foreground actions: ${input.operations.join(", ")}`,
    `Approximate duration / budget: up to ${minutes} minute(s) and ${input.maxActions} foreground action(s).`,
    `Visible busy state: ${FOREGROUND_TAKEOVER_BUSY_INDICATOR}.`,
    `Stop: ${FOREGROUND_TAKEOVER_STOP_CHANNELS.join("; ")}.`,
    "If the operator uses physical keyboard/mouse input during takeover, AppPilot stops immediately, releases held input and fences the runtime rather than mixing input streams.",
    "Decline to refuse with zero focus, keyboard or pointer input.",
  ].join("\n");
}

export function foregroundTakeoverPromptTitle(): string {
  return "AppPilot foreground takeover approval";
}
