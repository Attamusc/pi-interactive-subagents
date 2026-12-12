import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import type { NormalizedAgentDefinition } from "pi-agent-execution";
import { buildSubagentCatalog } from "../pi-extension/subagents/capabilities.ts";
import { canUseClaudeReadOnlyPolicy } from "../pi-extension/subagents/native-job.ts";

function role(name: string, fields: Partial<NormalizedAgentDefinition>, hidden = false) {
  return { name, definition: { name, metadata: {}, ...fields }, disableModelInvocation: hidden };
}

test("describes configured native and Pi routes without executing their binaries", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "subagent-catalog-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const marker = join(bin, "sentinel");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  const catalog = buildSubagentCatalog({
    snapshot: { rexParent: true, persistent: true, path: bin },
    agents: [
      role("claude-native", { runner: "claude", delegated: { runnerVersion: "2.1.325" }, model: "sonnet" }),
      role("neon-native", { runner: "agy", delegated: { runnerVersion: "1.5.25" }, model: "gemini-4-neon-low" }),
      role("scout", { runner: "pi", model: "github-copilot/gpt-test", thinking: "low", systemPrompt: { text: "PRIVATE_ROLE_TEXT" } }),
      role("hidden", { runner: "pi" }, true),
    ],
    acp: [{ name: "managed", placement: "rex-local", blockers: [] }],
    models: [{ model: { provider: "github-copilot", id: "gpt-test" }, thinkingLevel: "low" }], usingScopedModels: true,
  });
  const { targets } = catalog;
  const get = (id: string) => targets.find(target => target.id === id)!;
  assert.equal(get("agent:claude-native").status, "preflight_required");
  assert.equal(get("agent:claude-native").requiredRunnerVersion, "2.1.325");
  assert.equal(get("agent:claude-native").controls.interrupt, "unsupported");
  assert.equal(get("agent:claude-native").controls.resume, "unsupported");
  assert.equal(get("agent:claude-native").permissionPolicy, "native-harness");
  assert.match(get("agent:neon-native").blockers.join(" "), /No agy executable/);
  assert.equal(get("agent:scout").providerRoute, "pi:github-copilot");
  assert.deepEqual(get("agent:scout").dispatch, { agent: "scout" });
  assert.equal(get("acp:managed").providerRoute, null);
  assert.equal(get("acp:managed").controls.terminate, "rex-close-request");
  assert.equal(get("agent:hidden"), undefined);
  assert.equal(catalog.modelScope, "parent-scoped");
  assert.deepEqual(catalog.piModels, [{ provider: "github-copilot", model: "gpt-test", thinking: "low" }]);
  assert.equal(existsSync(marker), false);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_ROLE_TEXT/);
});

test("reports known parental blockers and bounds searchable output", () => {
  const agents = Array.from({ length: 35 }, (_, i) => role(`worker-${i}`, { model: "other/model" }));
  const common = { snapshot: { rexParent: false, persistent: false },
    agents, acp: [{ name: "managed", placement: "rex-local" as const, blockers: [] }], models: [], usingScopedModels: false };
  const all = buildSubagentCatalog(common);
  assert.equal(all.targets.length, 24);
  assert.equal(all.omittedTargets, 12);
  const filtered = buildSubagentCatalog({ ...common, search: "managed acp" });
  assert.equal(filtered.targets.length, 1);
  assert.equal(filtered.targets[0].status, "unavailable");
  assert.match(filtered.targets[0].blockers.join(" "), /needs a Rex parent/);
});

test("remote ACP discovery defers verification to its configured Rex host", () => {
  const remote = buildSubagentCatalog({ snapshot: { rexParent: false, persistent: false },
    agents: [], acp: [{ name: "remote", placement: "rex-remote", blockers: [] }],
    models: [], usingScopedModels: false }).targets[0];
  assert.equal(remote.status, "preflight_required");
  assert.equal(remote.controls.terminate, "rex-close-request");
  assert.equal(remote.configuredModel, null);
});

test("shares the restricted Claude Rex policy with the launcher", () => {
  const profile = { name: "review", runner: "claude" as const, metadata: {}, native: {
    runnerVersion: "2.1.325", nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk" as const,
    workspaceTrust: "existing" as const, allow: [], deny: [], mcp: {},
  } };
  assert.equal(canUseClaudeReadOnlyPolicy(profile), true);
  assert.equal(canUseClaudeReadOnlyPolicy({ ...profile, native: { ...profile.native, allow: ["Bash"] } }), false);
  assert.equal(canUseClaudeReadOnlyPolicy({ ...profile, runner: "copilot" }), false);

  const input = { agents: [role("review", profile), role("retired", { ...profile, runner: "copilot" })],
    acp: [], models: [], usingScopedModels: false };
  const outsideRex = buildSubagentCatalog({ ...input, snapshot: { rexParent: false, persistent: true } });
  assert.equal(outsideRex.backend, null);
  for (const target of outsideRex.targets) {
    assert.equal(target.placement, "none");
    assert.equal(target.status, "unavailable");
    assert.equal(target.controls.resume, "unsupported");
  }
  const rex = buildSubagentCatalog({ ...input, snapshot: { rexParent: true, persistent: true } });
  assert.equal(rex.targets.find(({ id }) => id === "agent:review")?.controls.resume, "unsupported");
  assert.match(rex.targets.find(({ id }) => id === "agent:retired")!.blockers.join(" "), /does not have a Rex adapter/);
});
