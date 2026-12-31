// Optional host-only Playwright runner. No import is performed until prepare.
// The host must supply an exact runner version and sha256 before starting it.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const VERSION = 1;
const MAX_FRAME = 64 * 1024;
const MAX_TOTAL = 1024 * 1024;
const MAX_STEPS = 128;
const MAX_CAPTURE = 64 * 1024;
const RUNNER_VERSION = process.env.BROWSER_RUNNER_VERSION || "unversioned";
let chromium;
let context;
let profileDir;
let page;
let jobId;
let observationToken;
let approvedOrigin;
let expectedBuild;
let lastSequence = 0;
let steps = 0;
let totalBytes = 0;
let input = Buffer.alloc(0);
let queue = Promise.resolve();
const actions = new Set();

function frame(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length === 0 || body.length > MAX_FRAME) throw new Error("response frame too large");
  const result = Buffer.allocUnsafe(body.length + 4);
  result.writeUInt32BE(body.length, 0);
  body.copy(result, 4);
  return result;
}

function send(request, ok, value, code, error, token = observationToken) {
  const response = {
    version: VERSION,
    jobId: request.jobId,
    sequence: request.sequence,
    observationToken: token,
    deadline: request.deadline,
    operation: request.operation,
    ok,
    ...(code ? { code } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(error ? { error: String(error).slice(0, 300) } : {}),
  };
  process.stdout.write(frame(response));
}

function rotateToken() {
  observationToken = randomBytes(16).toString("hex");
  return observationToken;
}

function allowed(url) {
  if (url === "about:blank" || url.startsWith("data:")) return true;
  try {
    return new URL(url).origin === approvedOrigin;
  } catch {
    return false;
  }
}

async function closeContext() {
  // A missing context with a profile means startup/close is uncertain. Keep the
  // profile for host recovery instead of deleting a possibly live profile.
  if (!context && profileDir) throw new Error("PROFILE_CLEANUP_REQUIRED");
  const oldContext = context;
  if (oldContext) await oldContext.close();
  context = undefined;
  page = undefined;
  if (profileDir) {
    const owned = profileDir;
    profileDir = undefined;
    // Reach this point only after the owned context closed successfully.
    rmSync(owned, { recursive: true, force: true });
  }
}

async function openContext() {
  await closeContext();
  profileDir = mkdtempSync(path.join(tmpdir(), "pi-row8-browser-"));
  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    args: ["--no-first-run", "--disable-background-networking", "--disable-dev-shm-usage"],
  });
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (allowed(url)) await route.continue();
    else await route.abort("blockedbyclient");
  });
  context.on("page", (opened) => {
    if (opened !== page) void opened.close().catch(() => undefined);
  });
  page = context.pages()[0] || await context.newPage();
  page.on("popup", (popup) => void popup.close().catch(() => undefined));
  page.on("download", (download) => void download.cancel().catch(() => undefined));
}

async function observe(payload) {
  if (!page) throw new Error("browser context is not ready");
  const observation = await page.evaluate(() => {
    const elements = [...document.querySelectorAll("[id]")]
      .filter((element) => {
        const style = getComputedStyle(element);
        return style.display !== "none" && style.visibility !== "hidden" &&
          element.getClientRects().length > 0 && !element.closest("[hidden]");
      })
      .slice(0, 256)
      .map((element) => ({ id: element.id, text: (element.innerText || element.textContent || "").trim().slice(0, 16000), visible: true }));
    return { url: location.href, text: (document.body?.innerText || "").slice(0, 16000), elements };
  });
  if (payload.capture) {
    const capture = await page.screenshot({ type: "png" });
    if (capture.length > MAX_CAPTURE) throw new Error("CAPTURE_TOO_LARGE");
    observation.capture = capture.toString("base64");
  }
  return observation;
}

async function act(payload) {
  if (!page) throw new Error("browser context is not ready");
  const key = JSON.stringify(payload);
  if (actions.has(key)) return { accepted: false, code: "DUPLICATE_ACTION" };
  actions.add(key);
  if (payload.action === "navigate") {
    if (!allowed(payload.url)) return { accepted: false, code: "ORIGIN_DENIED" };
    await page.goto(payload.url, { waitUntil: "domcontentloaded" });
  } else if (payload.action === "wait") {
    if (payload.elementId) await page.locator(`#${payload.elementId}`).waitFor({ state: "visible" });
    else await page.waitForTimeout(75);
  } else {
    const locator = page.locator(`#${payload.elementId}`);
    if (await locator.count() === 0 || !await locator.isVisible()) return { accepted: false, code: "STALE_ELEMENT" };
    if (payload.action === "fill") await locator.fill(String(payload.value ?? ""));
    else if (payload.action === "click") await locator.click();
    else if (payload.action === "press") await locator.press(String(payload.value ?? "Enter"));
    // Allow the fixture's same-origin fetch/render to settle before observation.
    await page.waitForTimeout(75);
  }
  return { accepted: true };
}

async function handle(request) {
  if (!request || request.version !== VERSION || typeof request.jobId !== "string" ||
      !Number.isSafeInteger(request.sequence) || !Number.isSafeInteger(request.deadline) ||
      !request.payload || typeof request.payload !== "object") {
    return;
  }
  if (request.sequence <= lastSequence || request.jobId !== jobId && jobId !== undefined) {
    send(request, false, undefined, "STALE_SEQUENCE", "stale or duplicate request");
    return;
  }
  if (jobId !== undefined && request.operation !== "prepare" && request.observationToken !== observationToken) {
    send(request, false, undefined, "STALE_OBSERVATION", "stale observation token");
    return;
  }
  if (Date.now() > request.deadline) {
    send(request, false, undefined, "DEADLINE_EXCEEDED", "request deadline passed");
    return;
  }
  lastSequence = request.sequence;
  steps += 1;
  totalBytes += Buffer.byteLength(JSON.stringify(request));
  if (steps > MAX_STEPS || totalBytes > MAX_TOTAL) {
    send(request, false, undefined, "LIMIT_EXCEEDED", "runner bounds exceeded");
    return;
  }
  try {
    if (request.operation === "prepare") {
      if (jobId !== undefined) throw new Error("job already prepared");
      jobId = request.jobId;
      approvedOrigin = new URL(request.payload.origin).origin;
      expectedBuild = request.payload.expectedBuild;
      rotateToken();
      try {
        ({ chromium } = await import("playwright"));
      } catch {
        send(request, false, undefined, "PLAYWRIGHT_UNAVAILABLE", "Playwright is not installed; no browser was launched");
        return;
      }
      await openContext();
      await page.goto(approvedOrigin, { waitUntil: "domcontentloaded" });
      const build = await page.evaluate(() => document.documentElement.dataset.build);
      if (build !== expectedBuild) throw new Error("BUILD_MISMATCH");
      send(request, true, { ready: true, build, origin: approvedOrigin, pid: process.pid, runnerVersion: RUNNER_VERSION });
      return;
    }
    if (request.operation === "observe") {
      send(request, true, await observe(request.payload));
      return;
    }
    if (request.operation === "act") {
      const result = await act(request.payload);
      send(request, result.accepted !== false, result.accepted === false ? undefined : result,
        result.code, result.accepted === false ? "browser action was rejected" : undefined);
      return;
    }
    if (request.operation === "reset") {
      await openContext();
      actions.clear();
      rotateToken();
      send(request, true, { reset: true }, undefined, undefined, observationToken);
      return;
    }
    if (request.operation === "stop") {
      await closeContext();
      send(request, true, { stopped: true });
      return;
    }
    if (request.operation === "dispose") {
      await closeContext();
      send(request, true, { disposed: true });
      setTimeout(() => process.exit(0), 20);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "runner error";
    const code = message === "BUILD_MISMATCH" ? "BUILD_MISMATCH" : "RUNNER_ERROR";
    send(request, false, undefined, code, code === "RUNNER_ERROR" ? "browser runner operation failed" : message);
  }
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  if (input.length > MAX_FRAME + 4 || totalBytes + input.length > MAX_TOTAL) {
    process.stderr.write("runner input bound exceeded\n");
    process.exit(2);
  }
  while (input.length >= 4) {
    const length = input.readUInt32BE(0);
    if (length === 0 || length > MAX_FRAME) process.exit(2);
    if (input.length < length + 4) break;
    const body = input.subarray(4, length + 4);
    input = input.subarray(length + 4);
    let request;
    try {
      request = JSON.parse(body.toString("utf8"));
    } catch {
      process.exit(2);
    }
    queue = queue.then(() => handle(request)).catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : "runner failure"}\n`);
    });
  }
});
process.stdin.on("end", () => { void queue.finally(() => process.exit(0)); });
