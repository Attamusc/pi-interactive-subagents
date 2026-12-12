import assert from "node:assert/strict";
import { test } from "node:test";
import { createAcpBackend } from "../../pi-extension/subagents/acp-backend.ts";

// Set only for a disposable Rex session and a pre-staged rex-acp-peer.ts fixture.
const config = process.env.PI_TEST_REMOTE_ACP_CONFIG;
test("remote Rex ACP correlates launch, ACP close, worker exit and forward removal", { skip: !config, timeout: 30_000 }, async (t) => {
  let retainCount = 0;
  const notifications: { message: any; options: any }[] = [];
  const result = Promise.withResolvers<(typeof notifications)[number]>();
  const backend = createAcpBackend((message, options) => {
    const notification = { message, options };
    notifications.push(notification);
    result.resolve(notification);
  }, () => {
    retainCount++;
    return () => { retainCount--; };
  }, config);
  t.after(() => backend.dispose());
  assert.deepEqual(backend.catalog().entries.find((entry) => entry.name === "managed-remote"), {
    name: "managed-remote", placement: "rex-remote", blockers: [],
  });
  const ack = await backend.launch({ name: "Remote Rex fixture", task: "Return one managed ACP marker.", acpProfile: "managed-remote" });
  assert.equal(ack.details.status, "started", ack.content[0].text);
  assert.equal(retainCount, 1);
  const rexJob = ack.details.rexJob;
  assert.ok(rexJob && "kind" in rexJob && rexJob.kind === "remote");
  t.diagnostic(`Rex worker ${rexJob.session} / ${rexJob.block}`);

  const { message, options } = await result.promise;
  assert.equal(message.customType, "subagent_result");
  assert.match(message.content, /Managed ACP worker marker/);
  assert.equal(message.details.id, ack.details.id);
  assert.deepEqual(message.details.rexJob, rexJob);
  assert.equal(message.details.status, "completed");
  assert.equal(message.details.sessionClosed, true);
  assert.deepEqual(message.details.workerExit, { status: "exited", exitCode: 0 });
  assert.equal(message.details.forwardCleanup.status, "removed");
  assert.notEqual(message.details.forwardCleanup.block, rexJob.block);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
  assert.equal(notifications.length, 1);
  assert.equal(retainCount, 0);
});
