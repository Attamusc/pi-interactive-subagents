import assert from "node:assert/strict";
import { test } from "node:test";
import { launchRexChild, launchDetachedRexChild, observeDetachedRexExit, closeRexChild, observeRexBlock, resolveRexConnection, rexTaskLabel, sendRexEscape, type RexConnection, type RexRun } from "../pi-extension/subagents/rex.ts";

const parent = "block:parent";
const child = "block:child";
const session = "session:owner";
const endpoint = "unix:///tmp/rex.sock";
const identity = { endpoint, instance_id: "instance", api_revision: 31, principal: { kind: "peer", transport: "unix", uid: process.getuid!() } };
const parentView = { session_id: session, block: { block_id: parent, creator_name: "com.superlogical.terminal" } };
const connection: RexConnection = { endpoint, instance: "instance", parent, session, executable: "/bin/rex" };
const spec = { cwd: "/workspace/project", label: "Scout [fixture]", script: "/workspace/launch.sh" };

test("the Rex task name comes first and the run ID still disambiguates it", () => {
  assert.equal(rexTaskLabel("Audit build timings", "a1b2c3d4"), "Audit build timings [a1b2c3d4]");
  assert.equal(rexTaskLabel("Plan\n\u001b]52;c;SECRET\u0007\u202e task", "id"), "Plan task [id]");
  assert.equal(rexTaskLabel("☃".repeat(101), "id"), `${"☃".repeat(100)} [id]`);
  assert.equal(rexTaskLabel("\u001b[31m\u0000", "id"), "Subagent [id]");
});

function fake(replies: unknown[]) {
  const commands: string[][] = [];
  const run: RexRun = async (_exe, args) => {
    assert.deepEqual(args.slice(0, 5), ["--autostart=false", "--server", endpoint, "--timeout", "3s"]);
    commands.push(args.slice(5));
    assert.ok(replies.length, "unexpected Rex command");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply);
  };
  return { commands, run };
}

test("Rex accepts a newer API and rejects old or malformed server revisions before launch", async () => {
  const current = fake([{ ...identity, api_revision: 32 }, parentView, { block_ids: [child] }]);
  assert.equal((await launchRexChild(connection, { ...spec, interactive: true }, current.run)).block, child);
  for (const api_revision of [30, 31.5, "32", undefined]) {
    const invalid = fake([{ ...identity, api_revision }]);
    await assert.rejects(() => launchRexChild(connection, { ...spec, interactive: true }, invalid.run), /Rex API 31 or newer/);
    assert.deepEqual(invalid.commands, [["whoami", "--json"]]);
  }
});

test("a newer Rex API must still prove same-user Unix socket identity", async () => {
  for (const principal of [{ ...identity.principal, uid: identity.principal.uid + 1 }, { ...identity.principal, transport: "tcp" }]) {
    const { run, commands } = fake([{ ...identity, api_revision: 32, principal }]);
    await assert.rejects(() => launchRexChild(connection, { ...spec, interactive: true }, run), /same-user local server/);
    assert.deepEqual(commands, [["whoami", "--json"]]);
  }
});

for (const interactive of [true, false]) {
  test(`Rex launches ${interactive ? "a visible anchored split" : "an unfocused background tab"} directly`, async () => {
    const { run, commands } = fake([identity, parentView, { block_ids: [child] }]);
    const host = await launchRexChild(connection, { ...spec, interactive }, run);
    assert.equal(host.block, child);
    assert.equal(commands.length, 3);
    if (interactive) {
      assert.deepEqual(commands[2], [
        "split", "-b", parent, "--split=right", "-s", session, "--focus=false", "--keep-open", "--shell=none", "-c", spec.cwd,
        "--label", spec.label, "--json", "--", "/bin/bash", spec.script,
      ]);
    } else {
      assert.deepEqual(commands[2].slice(0, -1), ["api", "call", "-s", session, "session.new_window"]);
      assert.deepEqual(JSON.parse(commands[2].at(-1)!), {
        focus: false,
        window_label: spec.label,
        layout: { block: {
          flavor: "com.superlogical.terminal.shell", label: spec.label,
          options: { shell: "none", cwd: spec.cwd, command: ["/bin/bash", spec.script], exit: { on_completion: false } },
        } },
      });
    }
  });
}

test("managed ACP uses a single detached launch attempt and preserves an independent exit code", async () => {
  const argv = ["/bin/node", "/fixtures/relay.mjs", "/tmp/fixture.sock"];
  const spec = { cwd: "/work", label: "Detached", key: "acp-run", argv };
  const created = fake([identity, parentView, { block_id: child }]);
  const job = await launchDetachedRexChild(connection, spec, created.run);
  assert.deepEqual(created.commands[2].slice(0, -1), ["api", "call", "-s", session, "session.new_block"]);
  assert.deepEqual(JSON.parse(created.commands[2].at(-1)!), {
    flavor: "com.superlogical.terminal.shell", label: spec.label, idempotency_key: spec.key,
    options: { shell: "none", cwd: spec.cwd, command: argv, exit: { on_completion: false } },
  });
  const partial = fake([identity, parentView, { block_id: parent }]);
  await assert.rejects(() => launchDetachedRexChild(connection, spec, partial.run), /launch unconfirmed/);
  assert.equal(partial.commands.length, 3);
  const nonzero = Object.assign(new Error("Rex returned the child's status"), { stdout: '{"exit_code":5}' });
  assert.deepEqual(await observeDetachedRexExit(job, fake([identity, nonzero, identity]).run), { status: "exited", exitCode: 5 });
  assert.deepEqual(await observeDetachedRexExit(job, fake([identity, { error: "missing" }]).run), { status: "unconfirmed" });
  assert.deepEqual(await observeDetachedRexExit(job, fake([identity, { exit_code: 0 }, { ...identity, instance_id: "new" }]).run), { status: "unconfirmed" });
});

test("a changed Rex server fails before a pane can be closed", async () => {
  const { run, commands } = fake([{ ...identity, instance_id: "replacement" }]);
  await assert.rejects(() => closeRexChild({ ...connection, block: child }, run), /server identity changed/);
  assert.deepEqual(commands, [["whoami", "--json"]]);
});

test("an ambiguous launch is neither replayed nor cleaned up by guessing a block", async () => {
  const { run, commands } = fake([identity, parentView, { block_ids: [parent, child] }]);
  await assert.rejects(() => launchRexChild(connection, { ...spec, interactive: true }, run), /launch unconfirmed/);
  assert.equal(commands.length, 3);
});

test("a moved Rex parent cannot launch a background tab in a stale session", async () => {
  const { run, commands } = fake([identity, { ...parentView, session_id: "session:moved" }]);
  await assert.rejects(() => launchRexChild(connection, { ...spec, interactive: false }, run), /parent moved/);
  assert.equal(commands.length, 2);
});

const missingChild = { results: [{ query: child, status: "not_found" }] };
const foundChild = { results: [{ query: child, status: "resolved", target: { kind: "session", session_id: "session:moved" } }] };

test("a rejected close accepts exact server-wide absence but does not close a moved child", async () => {
  const host = { ...connection, block: child };
  const closeRejected = new Error("target not found in original session");
  const absent = fake([identity, closeRejected, identity, missingChild, identity]);
  await closeRexChild(host, absent.run);
  assert.equal(absent.commands.filter(cmd => cmd[0] === "block" && cmd[1] === "close").length, 1);
  const moved = fake([identity, closeRejected, identity, foundChild, identity]);
  await assert.rejects(() => closeRexChild(host, moved.run), /removal unconfirmed/);
  assert.equal(moved.commands.filter(cmd => cmd[0] === "block" && cmd[1] === "close").length, 1);
});

test("Escape targets only the captured child; close requires separate removal evidence", async () => {
  const { run, commands } = fake([identity, {}, identity, {}, identity, missingChild, identity]);
  const host = { ...connection, block: child };
  await sendRexEscape(host, run);
  await closeRexChild(host, run);
  assert.deepEqual(commands.filter(cmd => cmd[0] !== "whoami"), [
    ["send-key", "-s", session, "-b", child, "escape"],
    ["block", "close", "-s", session, child],
    ["api", "call", "target.resolve", JSON.stringify({ kinds: ["session"], queries: [child] })],
  ]);
  const retained = fake([identity, {}, identity, foundChild, identity]);
  await assert.rejects(() => closeRexChild(host, retained.run), /removal unconfirmed/);
  await assert.rejects(() => closeRexChild({ ...host, block: parent }, retained.run), /distinct child ID/);
  const replaced = fake([identity, {}, identity, missingChild, { ...identity, instance_id: "replacement" }]);
  await assert.rejects(() => closeRexChild(host, replaced.run), /server identity changed/);
});

test("Rex treats Pi status as advisory only on the matching original terminal wrapper", async () => {
  const host = { ...connection, block: child };
  const processInfo = { child: { pid: 12, user_id: process.getuid!() } };
  const blocked = { records: [{ state: "blocked", app: "pi", kind: "permission", owner: { pid: 12 } }] };
  assert.deepEqual(await observeRexBlock(host, 12, fake([identity, processInfo, blocked, identity]).run), { wrapperPid: 12, blocked: "permission" });
  assert.equal(await observeRexBlock(host, 99, fake([identity, processInfo, blocked, identity]).run), undefined);
  assert.equal(await observeRexBlock(host, 12, fake([identity, processInfo, { records: [{ state: "blocked", app: "pi", owner: { pid: 432 } }] }, identity]).run), undefined);
  await assert.rejects(() => observeRexBlock(host, 12, fake([identity, processInfo, blocked, { ...identity, instance_id: "replacement" }]).run), /server identity changed/);
});

test("Rex default discovery rejects a different block without touching it", async () => {
  const commands: string[][] = [];
  const run: RexRun = async (_exe, args) => {
    commands.push(args);
    return JSON.stringify({ ...identity, session_id: session, block_id: child });
  };
  await assert.rejects(() => resolveRexConnection({ REX_BLOCK: parent }, run), /could not resolve the inherited block/);
  assert.deepEqual(commands, [["--autostart=false", "--timeout", "3s", "whoami", "--json"]]);
});

test("Rex requires an inherited block before it calls the CLI", async () => {
  for (const REX_BLOCK of [undefined, "not-a-block"]) {
    await assert.rejects(() => resolveRexConnection({ REX_BLOCK, REX_SERVER: endpoint }, async () => {
      assert.fail("Rex CLI must not run without inherited block identity");
    }), /REX_BLOCK required/);
  }
});
