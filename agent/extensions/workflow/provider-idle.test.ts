/**
 * Provider idle-timeout visibility — read-only settings parse and warning.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PROVIDER_IDLE_TIMEOUT_MS,
  providerIdleWarning,
  readProviderIdleTimeout,
} from "./provider-idle.ts";

function withSettings(value: unknown, run: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-idle-"));
  try {
    const file = path.join(dir, "settings.json");
    if (value !== undefined) {
      fs.writeFileSync(
        file,
        typeof value === "string" ? value : JSON.stringify(value),
      );
    }
    run(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a missing or malformed file uses the SDK default", () => {
  withSettings(undefined, (file) => {
    assert.deepEqual(readProviderIdleTimeout("", file), {
      effectiveMs: DEFAULT_PROVIDER_IDLE_TIMEOUT_MS,
      source: "default",
    });
  });
  withSettings("{not json", (file) => {
    assert.equal(
      readProviderIdleTimeout("", file).effectiveMs,
      DEFAULT_PROVIDER_IDLE_TIMEOUT_MS,
    );
  });
});

test("httpIdleTimeoutMs is read, and retry.provider.timeoutMs wins", () => {
  withSettings({ httpIdleTimeoutMs: 600_000 }, (file) => {
    assert.deepEqual(readProviderIdleTimeout("", file), {
      effectiveMs: 600_000,
      source: "httpIdleTimeoutMs",
    });
  });
  withSettings(
    { httpIdleTimeoutMs: 600_000, retry: { provider: { timeoutMs: 120_000 } } },
    (file) => {
      assert.deepEqual(readProviderIdleTimeout("", file), {
        effectiveMs: 120_000,
        source: "retry.provider.timeoutMs",
      });
    },
  );
});

test("0 or disabled means no host bound", () => {
  withSettings({ httpIdleTimeoutMs: "disabled" }, (file) => {
    assert.equal(readProviderIdleTimeout("", file).effectiveMs, undefined);
  });
  withSettings({ retry: { provider: { timeoutMs: 0 } } }, (file) => {
    assert.equal(readProviderIdleTimeout("", file).effectiveMs, undefined);
  });
});

test("the warning names a disabled or wider bound and stays advisory", () => {
  assert.match(
    providerIdleWarning({ effectiveMs: undefined, source: "disabled" }, 1_200_000) ??
      "",
    /disabled/,
  );
  assert.match(
    providerIdleWarning(
      { effectiveMs: 3_600_000, source: "httpIdleTimeoutMs" },
      1_200_000,
    ) ?? "",
    /longer than/,
  );
  assert.equal(
    providerIdleWarning(
      { effectiveMs: 300_000, source: "httpIdleTimeoutMs" },
      1_200_000,
    ),
    undefined,
  );
});
