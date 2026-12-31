/** Disposable loopback-only receipt application. No external services are used. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RECEIPT_FIXTURE_BUILD = "receipt-fixture-1" as const;
const MAX_BODY_BYTES = 16 * 1024;

export interface ReceiptDatabase {
  version: 1;
  build: typeof RECEIPT_FIXTURE_BUILD;
  order: {
    id: "PO-104";
    orderedUnits: 10;
    remaining: number;
    status: "open" | "closed";
  };
  stock: number;
  receipts: Array<{
    id: string;
    orderId: "PO-104";
    units: number;
    clerk: string;
    at: string;
  }>;
  shiftNotes: Array<{
    id: string;
    orderId: "PO-104";
    text: string;
    clerk: string;
    at: string;
  }>;
  history: Array<{
    id: string;
    kind: "receipt" | "shift-note";
    orderId: "PO-104";
    clerk: string;
    at: string;
    detail: string;
  }>;
}

export interface ReceiptAppOptions {
  databasePath: string;
  /** Test-only credentials; never read or retained by the independent checker. */
  accounts: Record<string, string>;
  /** Test seam for startup-timeout verification. */
  startupDelayMs?: number;
}

export interface ReceiptAppHandle {
  readonly origin: string;
  readonly databasePath: string;
  readonly ready: Promise<void>;
  stop(): Promise<void>;
}

function initialDatabase(): ReceiptDatabase {
  return {
    version: 1,
    build: RECEIPT_FIXTURE_BUILD,
    order: { id: "PO-104", orderedUnits: 10, remaining: 10, status: "open" },
    stock: 20,
    receipts: [],
    shiftNotes: [],
    history: [],
  };
}

function validDatabase(value: unknown): value is ReceiptDatabase {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Partial<ReceiptDatabase>;
  return state.version === 1 && state.build === RECEIPT_FIXTURE_BUILD &&
    state.order?.id === "PO-104" && state.order.orderedUnits === 10 &&
    typeof state.order.remaining === "number" && typeof state.stock === "number" &&
    Array.isArray(state.receipts) && Array.isArray(state.shiftNotes) && Array.isArray(state.history);
}

function writeDatabase(filePath: string, state: ReceiptDatabase): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function loadOrCreateDatabase(filePath: string): ReceiptDatabase {
  if (existsSync(filePath)) {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!validDatabase(parsed)) throw new Error("receipt database is invalid");
    return parsed;
  }
  const state = initialDatabase();
  writeDatabase(filePath, state);
  return state;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid JSON body");
  return parsed as Record<string, unknown>;
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  const header = request.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

function html(file: string): string {
  return readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
}

function staticFile(response: ServerResponse, file: string, type: string): void {
  const body = html(file);
  response.writeHead(200, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    // The fixture has no third-party resources; this is defense in depth.
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'",
  });
  response.end(body);
}

function stateResponse(state: ReceiptDatabase, clerk: string): Record<string, unknown> {
  return {
    order: state.order,
    stock: state.stock,
    receipts: state.receipts,
    shiftNotes: state.shiftNotes,
    history: state.history,
    clerk,
  };
}

export async function startReceiptApp(options: ReceiptAppOptions): Promise<ReceiptAppHandle> {
  const databasePath = path.resolve(options.databasePath);
  let state = loadOrCreateDatabase(databasePath);
  const accounts = { ...options.accounts };
  const sessions = new Map<string, string>();
  let port = 0;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      const method = request.method ?? "GET";
      const origin = request.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
        json(response, 403, { ok: false, code: "origin_denied" });
        return;
      }
      if (method === "GET" && url.pathname === "/api/health") {
        json(response, 200, { ready: true, build: RECEIPT_FIXTURE_BUILD });
        return;
      }
      if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        staticFile(response, "./public/index.html", "text/html; charset=utf-8");
        return;
      }
      if (method === "GET" && url.pathname === "/app.js") {
        staticFile(response, "./public/app.js", "text/javascript; charset=utf-8");
        return;
      }
      if (method === "POST" && url.pathname === "/api/login") {
        const input = await body(request);
        const clerk = typeof input.clerk === "string" ? input.clerk : "";
        const password = typeof input.password === "string" ? input.password : "";
        if (!accounts[clerk] || accounts[clerk] !== password) {
          json(response, 401, { ok: false, code: "login_denied" });
          return;
        }
        const token = randomBytes(24).toString("hex");
        sessions.set(token, clerk);
        response.setHeader("set-cookie", `receipt_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
        json(response, 200, { ok: true, clerk });
        return;
      }
      const token = cookie(request, "receipt_session");
      const clerk = token ? sessions.get(token) : undefined;
      if (!clerk) {
        json(response, 401, { ok: false, code: "authentication_required" });
        return;
      }
      if (method === "GET" && url.pathname === "/api/state") {
        json(response, 200, stateResponse(state, clerk));
        return;
      }
      if (method === "POST" && url.pathname === "/api/receipt") {
        const input = await body(request);
        const units = input.units;
        if (!Number.isSafeInteger(units) || (units as number) < 1 || (units as number) > state.order.remaining) {
          json(response, 409, { ok: false, code: "invalid_receipt_quantity" });
          return;
        }
        const receipt = {
          id: `receipt-${state.receipts.length + 1}`,
          orderId: "PO-104" as const,
          units: units as number,
          clerk,
          at: new Date().toISOString(),
        };
        state.stock += receipt.units;
        state.order.remaining -= receipt.units;
        if (state.order.remaining === 0) state.order.status = "closed";
        state.receipts.push(receipt);
        state.history.push({
          id: `history-${state.history.length + 1}`,
          kind: "receipt",
          orderId: "PO-104",
          clerk,
          at: receipt.at,
          detail: `Received ${receipt.units} units on PO-104`,
        });
        writeDatabase(databasePath, state);
        json(response, 200, { ok: true, ...stateResponse(state, clerk) });
        return;
      }
      if (method === "POST" && url.pathname === "/api/shift-note") {
        const input = await body(request);
        if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 500) {
          json(response, 400, { ok: false, code: "invalid_shift_note" });
          return;
        }
        const note = {
          id: `shift-note-${state.shiftNotes.length + 1}`,
          orderId: "PO-104" as const,
          text: input.text.trim(),
          clerk,
          at: new Date().toISOString(),
        };
        state.shiftNotes.push(note);
        state.history.push({
          id: `history-${state.history.length + 1}`,
          kind: "shift-note",
          orderId: "PO-104",
          clerk,
          at: note.at,
          detail: note.text,
        });
        writeDatabase(databasePath, state);
        json(response, 200, { ok: true, ...stateResponse(state, clerk) });
        return;
      }
      json(response, 404, { ok: false, code: "not_found" });
    })().catch((error: unknown) => {
      if (!response.headersSent) json(response, 400, { ok: false, code: "bad_request" });
      else response.end();
      void error;
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback server did not bind");
  port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  const ready = (async () => {
    if (options.startupDelayMs) await new Promise((resolve) => setTimeout(resolve, options.startupDelayMs));
    if (stopped) throw new Error("receipt app stopped during startup");
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) });
    const health: unknown = await response.json();
    if (!response.ok || !health || typeof health !== "object" ||
        (health as { build?: unknown }).build !== RECEIPT_FIXTURE_BUILD) {
      throw new Error("receipt app readiness build mismatch");
    }
  })();
  // The caller owns the readiness result; this handler also prevents an
  // unhandled rejection when a startup timeout disposes the handle first.
  void ready.catch(() => undefined);

  return {
    origin,
    databasePath,
    ready,
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      return stopPromise;
    },
  };
}

/** Exported for deterministic app-level tests; the checker does not import it. */
export function receiptDatabaseForTest(filePath: string): ReceiptDatabase {
  return loadOrCreateDatabase(filePath);
}
