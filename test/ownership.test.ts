import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { __test__ as testApi } from "../pi-extension/subagents/index.ts";
import { buildVisibleCompletionPaths } from "../pi-extension/subagents/completion.ts";
import { createVisibleCompletionState } from "../pi-extension/subagents/completion-watch.ts";
import { fakeRexControl } from "./rex-control-fixture.ts";

it("shuts down directly owned Rex children and releases only confirmed process exits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-shutdown-"));
  const rex = fakeRexControl(dir);
  const owned = ["exited-1", "exited-2", "unconfirmed"].map(id => ({ id, block: `block:${id}`, controller: new AbortController() }));
  t.after(() => {
    for (const { id } of owned) testApi.releaseRunningSubagent(id);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const { id, block, controller } of owned) {
    const paths = buildVisibleCompletionPaths(dir, id);
    mkdirSync(dirname(paths.wrapperExit), { recursive: true });
    if (id !== "unconfirmed") {
      writeFileSync(paths.wrapperExit, JSON.stringify({ version: 1, runId: id, sourceId: `wrapper:${id}`, sequence: 1,
        observedAt: new Date().toISOString(), exit: { kind: "shell", shellStatus: 0 } }));
    }
    testApi.registerRunningSubagent({ id, name: id, surface: block, rexHost: rex.host(block), abortController: controller,
      completionState: createVisibleCompletionState(id), childSnapshotFile: paths.childSnapshot, wrapperExitFile: paths.wrapperExit } as any);
  }

  const failures = await testApi.shutdownOwnedSubagents("quit");
  assert.equal(failures.length, 1);
  assert.match(failures[0], /unconfirmed/);
  assert.deepEqual(owned.map(({ controller }) => controller.signal.reason), Array(3).fill("session_shutdown:quit"));
  assert.deepEqual(rex.commands().filter(args => args[0] === "block").map(args => args.at(-1)).sort(), owned.map(({ block }) => block).sort());
  assert.deepEqual([...testApi.runningSubagents.keys()], ["unconfirmed"]);
});
