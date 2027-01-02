// Windows-safe package test launcher.
// The explicit package.json script lists the new/registration-checked tests;
// this runner executes the remaining suite without exceeding cmd.exe limits.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  fs.readFileSync(path.join(here, "workflow-test-files.json"), "utf8"),
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(here, "package.json"), "utf8"),
);
const explicit = new Set(
  pkg.scripts.test
    .split(/\s+/)
    .filter((token) => token.endsWith(".test.ts")),
);
const files = manifest.filter(
  (file) => !explicit.has(file) && fs.existsSync(path.join(here, file)),
);

function runFile(file) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-transform-types", "--test", "--test-reporter=spec", file],
      { cwd: here, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ file, code: code ?? 1, out }));
    child.on("error", (error) =>
      resolve({ file, code: 1, out: String(error) }),
    );
  });
}

let next = 0;
const failures = [];
const workers = Array.from({ length: 4 }, async () => {
  for (;;) {
    const index = next++;
    if (index >= files.length) return;
    const result = await runFile(files[index]);
    if (result.code !== 0) failures.push(result);
  }
});
await Promise.all(workers);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error("\nFAILED: " + failure.file + "\n" + failure.out);
  }
  throw new Error(
    failures.length + " test file(s) failed: " +
      failures.map((f) => f.file).join(", "),
  );
}
console.log("Ran " + files.length + " remaining test files successfully.");
