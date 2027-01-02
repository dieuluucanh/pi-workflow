/**
 * M13 - approved retrieval and verifiable research artifacts.
 *
 * Egress policy is applied before a fetch, sources exist only from observed
 * retrievals, citations must match registered content, and artifacts are
 * immutable files outside the repository with validated containment, hashes,
 * branch ownership and retention.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  assessResearchDestination,
  canonicalResearchUrl,
  createResearchRegistry,
  decodeResearchRegistry,
  pruneResearchArtifacts,
  readResearchArtifact,
  recordResearchReference,
  recordResearchSource,
  researchArtifactRoot,
  sanitizeResearchQuery,
  validateResearchCitation,
  writeResearchArtifact,
  type ResearchRegistry,
} from "./research-evidence.ts";
import { tmpProject } from "./test-support.ts";

const HOSTS = ["docs.example.com", "example.com"];

test("egress: only approved public https destinations are allowed", () => {
  const ok = assessResearchDestination({
    url: "https://docs.example.com/page#section",
    approvedHosts: HOSTS,
  });
  assert.equal(ok.allowed, true);
  if (ok.allowed) {
    assert.equal(ok.canonicalUrl, "https://docs.example.com/page");
    assert.equal(ok.host, "docs.example.com");
  }
  for (const url of [
    "http://docs.example.com/page",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,x",
  ]) {
    const result = assessResearchDestination({ url, approvedHosts: HOSTS });
    assert.equal(result.allowed, false, url);
  }
  for (const url of [
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://10.1.2.3/x",
    "https://172.20.1.1/x",
    "https://192.168.1.1/x",
    "https://169.254.1.1/x",
  ]) {
    const result = assessResearchDestination({ url, approvedHosts: HOSTS });
    assert.equal(result.allowed, false, url);
    assert.equal((result as any).code, "private-address");
  }
  assert.equal(
    assessResearchDestination({
      url: "https://user:pass@example.com/x",
      approvedHosts: HOSTS,
    }).allowed,
    false,
  );
  assert.equal(
    assessResearchDestination({
      url: "https://evil.example.net/x",
      approvedHosts: HOSTS,
    }).allowed,
    false,
  );
  assert.equal(
    assessResearchDestination({ url: "https://example.com/x" }).allowed,
    false,
    "an empty policy is a closed gate",
  );
  assert.equal(
    assessResearchDestination({
      url: "https://example.com/x?q=sk-live-abcdef123",
      approvedHosts: HOSTS,
    }).allowed,
    false,
    "a secret query is refused",
  );
});

test("egress: queries are bounded and secret-free", () => {
  assert.equal(sanitizeResearchQuery("  how does settle work  "), "how does settle work");
  assert.equal(sanitizeResearchQuery("x".repeat(1_000))?.length, 400);
  assert.equal(sanitizeResearchQuery("token sk-live-abcdef123"), null);
  assert.equal(sanitizeResearchQuery("   "), null);
});

function observed(over: Record<string, unknown> = {}) {
  return {
    url: "https://docs.example.com/page",
    title: "Docs page",
    body: "the settle hook runs after the tool result",
    retrievedAt: 100,
    ...over,
  } as Parameters<typeof recordResearchSource>[1];
}

function registryWithSource(): { registry: ResearchRegistry; sourceId: string } {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), observed());
  assert.equal(recorded.ok, true);
  const value = (recorded as any);
  return { registry: value.registry, sourceId: value.source.sourceId };
}

test("registry: only observed retrievals become sources, mirrors dedupe", () => {
  const first = recordResearchSource(
    createResearchRegistry({ projectId: "p" }),
    observed({ url: "https://docs.example.com/page?utm_source=x#frag" }),
  );
  assert.equal(first.ok, true);
  const registry = (first as any).registry as ResearchRegistry;
  assert.equal(registry.sources.length, 1);
  assert.equal(registry.sources[0]!.url, "https://docs.example.com/page");
  assert.match(registry.sources[0]!.contentDigest, /^[0-9a-f]{64}$/);
  assert.match(registry.sources[0]!.sourceId, /^src-[0-9a-f]{12}$/);
  assert.ok(registry.sources[0]!.excerpt.length <= 600);

  // Same URL, same body, different mirror parameters: deduplicated.
  const mirror = recordResearchSource(registry, observed({ url: "https://docs.example.com/page?ref=mirror" }));
  assert.equal(mirror.ok, true);
  assert.equal((mirror as any).duplicate, true);
  assert.equal(((mirror as any).registry as ResearchRegistry).sources.length, 1);

  // Same URL, different content: a new versioned source, not an overwrite.
  const changed = recordResearchSource(registry, observed({ body: "the page changed" }));
  assert.equal(changed.ok, true);
  assert.equal(((changed as any).registry as ResearchRegistry).sources.length, 2);

  assert.equal(
    recordResearchSource(registry, observed({ body: "" })).ok,
    false,
  );
  const unredactable = recordResearchSource(
    registry,
    observed({ body: "key sk-live-abcdef123 is here" }),
  );
  assert.equal(unredactable.ok, false);
  assert.equal((unredactable as any).code, "redaction");
});

test("registry: inferences, negative results and inaccessible refs stay separate", () => {
  const { registry } = registryWithSource();
  let next = recordResearchReference(registry, {
    kind: "inference",
    text: "the hook probably lives in index.ts",
    at: 101,
  });
  next = recordResearchReference(next, {
    kind: "negative",
    text: "no test covers this",
    at: 102,
  });
  next = recordResearchReference(next, {
    kind: "inaccessible",
    text: "404 page",
    url: "https://docs.example.com/missing",
    reason: "404",
    at: 103,
  });
  assert.equal(next.sources.length, 1, "references never become sources");
  assert.deepEqual(
    next.references.map((reference) => reference.kind),
    ["inference", "negative", "inaccessible"],
  );
});

test("citations: fabricated and forged citations are rejected", () => {
  const { registry, sourceId } = registryWithSource();
  assert.equal(validateResearchCitation(registry, { sourceId }).ok, true);
  const fabricated = validateResearchCitation(registry, { sourceId: "src-000000000000" });
  assert.equal(fabricated.ok, false);
  assert.equal((fabricated as any).code, "fabricated");
  const forged = validateResearchCitation(registry, {
    sourceId,
    digest: "f".repeat(64),
  });
  assert.equal(forged.ok, false);
  assert.equal((forged as any).code, "forged");
  assert.equal(
    validateResearchCitation(registry, { url: "https://docs.example.com/page" }).ok,
    true,
  );
  assert.equal(
    validateResearchCitation(registry, { url: "https://made-up.example.com/x" }).ok,
    false,
  );
  assert.equal(canonicalResearchUrl("https://Docs.Example.com/a#b"), "https://docs.example.com/a");
});

test("artifacts: immutable, contained, hashed and restorable", () => {
  const { cwd, agentDir } = tmpProject();
  const written = writeResearchArtifact({
    agentDir,
    projectId: "project-1",
    branchId: "branch-a",
    kind: "report",
    body: { findings: ["settle runs after the result"] },
    now: 1_000,
  });
  assert.equal(written.ok, true);
  const file = (written as any).file as string;
  assert.ok(file.startsWith(path.resolve(researchArtifactRoot({ agentDir, projectId: "project-1" }))));
  assert.equal(file.startsWith(cwd), false, "artifacts live outside the repository");
  const read = readResearchArtifact({
    agentDir,
    projectId: "project-1",
    branchId: "branch-a",
    file,
    now: 1_000,
  });
  assert.equal(read.ok, true);
  assert.deepEqual((read as any).body, { findings: ["settle runs after the result"] });

  // Another branch never reads it.
  assert.equal(
    readResearchArtifact({
      agentId: agentDir,
      agentDir,
      projectId: "project-1",
      branchId: "branch-b",
      file,
      now: 1_000,
    } as any).ok,
    false,
  );
  // A path outside the root is refused.
  assert.equal(
    readResearchArtifact({
      agentDir,
      projectId: "project-1",
      branchId: "branch-a",
      file: path.join(cwd, "outside.json"),
      now: 1_000,
    }).ok,
    false,
  );
  // Retention is enforced on read.
  assert.equal(
    readResearchArtifact({
      agentDir,
      projectId: "project-1",
      branchId: "branch-a",
      file,
      now: 1_000 + 30 * 86_400_000,
    }).ok,
    false,
  );
});

test("artifacts: tampering, secrets and interrupted writes are refused", () => {
  const { agentDir } = tmpProject();
  const written = writeResearchArtifact({
    agentDir,
    projectId: "p",
    branchId: "b",
    kind: "manifest",
    body: { a: 1 },
    now: 5,
  });
  const file = (written as any).file as string;
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"a": 1', '"a": 2'));
  const tampered = readResearchArtifact({
    agentDir,
    projectId: "p",
    branchId: "b",
    file,
    now: 5,
  });
  assert.equal(tampered.ok, false);
  assert.equal((tampered as any).code, "hash-mismatch");

  const secret = writeResearchArtifact({
    agentDir,
    projectId: "p",
    branchId: "b",
    kind: "report",
    body: { note: "sk-live-abcdef123" },
    now: 6,
  });
  assert.equal(secret.ok, false);
  assert.equal((secret as any).code, "redaction");

  const dir = path.dirname(file);
  const before = fs.readdirSync(dir).filter((name) => !name.startsWith(".tmp-")).length;
  const interrupted = writeResearchArtifact({
    agentDir,
    projectId: "p",
    branchId: "b",
    kind: "checkpoint",
    body: { b: 2 },
    now: 7,
    rename: () => {
      throw new Error("interrupted");
    },
  });
  assert.equal(interrupted.ok, false);
  assert.equal((interrupted as any).code, "write-failed");
  const after = fs.readdirSync(dir).filter((name) => !name.startsWith(".tmp-")).length;
  assert.equal(after, before, "an interrupted write leaves no artifact");
});

test("registry: session restore recomputes provenance and rejects tampering", () => {
  const { registry, sourceId } = registryWithSource();
  const restored = decodeResearchRegistry(registry);
  assert.ok(restored);
  assert.equal(restored.sources[0]?.sourceId, sourceId);
  assert.equal(restored.revision, registry.revision);
  const tampered = {
    ...registry,
    sources: [{ ...registry.sources[0]!, excerpt: "forged excerpt" }],
  };
  assert.equal(decodeResearchRegistry(tampered), undefined);
  const forged = {
    ...registry,
    sources: [{ ...registry.sources[0]!, sourceId: "src-000000000000" }],
  };
  assert.equal(decodeResearchRegistry(forged), undefined);
  const digestForged = {
    ...registry,
    sources: [{ ...registry.sources[0]!, contentDigest: "f".repeat(64) }],
  };
  assert.equal(decodeResearchRegistry(digestForged), undefined);
});

test("artifacts: pruning keeps the newest bounded set", () => {
  const { agentDir } = tmpProject();
  for (let index = 0; index < 4; index += 1) {
    const written = writeResearchArtifact({
      agentDir,
      projectId: "p",
      branchId: "b",
      kind: "checkpoint",
      body: { index },
      now: 10 + index,
    });
    assert.equal(written.ok, true);
  }
  const pruned = pruneResearchArtifacts({ agentDir, projectId: "p", branchId: "b", keep: 2 });
  assert.equal(pruned.removed.length, 2);
  const dir = path.join(researchArtifactRoot({ agentDir, projectId: "p" }), "b");
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".json")).length, 2);
});
