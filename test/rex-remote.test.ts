import assert from "node:assert/strict";
import { test } from "node:test";
import { RexLaunchUnconfirmed, type RexRun } from "../pi-extension/subagents/rex.ts";
import {
  closeRemoteRexJob, launchRemoteDetached, observeRemoteRexExit, remoteRexArgv, resolveRemoteRexTarget,
  RemoteRexLaunchUnconfirmed, waitRemoteRexReady, type RemoteRexConfig, type RemoteRexJob, type RemoteRexTarget,
} from "../pi-extension/subagents/rex-remote.ts";

const endpoint = "https://worker.example.test:443";
const session = "session:dedicated";
const block = "block:relay";
const hostId = "host:worker";
const principalId = "418";
const executable = "/opt/bin/rex";
const config: RemoteRexConfig = { endpoint, session, hostId, principalId, node: "/opt/bin/node", relay: "/opt/relay.mjs", socketDir: "/run/user/1" };
const target: RemoteRexTarget = { kind: "remote", endpoint, session, hostId, principalId, instance: "instance-1", executable };
const job: RemoteRexJob = { ...target, block };
const identity = { endpoint: "https://worker.example.test", host_id: hostId, instance_id: target.instance, api_revision: 32, principal: { kind: "tailscale", transport: "tailscale", user_id: principalId } };
const whoami = ["whoami", "--json"];
const view = ["api", "call", "session.view", JSON.stringify({ session_id: session })];
const sessionView = { session_id: session };
const env = { PI_SUBAGENT_REX_BIN: executable, REX_SERVER: "unix:///ignore", REX_SESSION: "session:ignore" };
const spec = { cwd: "/work/project", label: "ACP worker", key: "run-one", argv: [config.node, config.relay, "literal;argument"] };

function fake(replies: unknown[]) {
  const commands: string[][] = [];
  const run: RexRun = async (exe, args) => {
    commands.push(args.slice(5));
    assert.equal(exe, executable);
    assert.deepEqual(args.slice(0, 5), ["--autostart=false", "--server", endpoint, "--timeout", "3s"]);
    assert.ok(replies.length, "unexpected Rex command");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply);
  };
  return { run, commands };
}

test("remote preflight pins the HTTPS server, Tailscale principal, instance and explicit session", async () => {
  const accepted = fake([identity, sessionView, identity]);
  assert.deepEqual(await resolveRemoteRexTarget(config, env, accepted.run), target);
  assert.deepEqual(accepted.commands, [whoami, view, whoami]);
  assert.deepEqual(remoteRexArgv(target, whoami), ["--autostart=false", "--server", endpoint, "--timeout", "3s", ...whoami]);

  for (const invalid of [
    { endpoint: "worker" }, { endpoint: "http://worker" }, { endpoint: "https://user:secret@worker" },
    { endpoint: "https://worker/a/.." }, { endpoint: "https://worker?" }, { endpoint: "https://worker#" },
    { hostId: "" }, { session: "dedicated" },
  ]) {
    const { run, commands } = fake([]);
    await assert.rejects(resolveRemoteRexTarget({ ...config, ...invalid }, env, run), /explicit HTTPS endpoint/);
    assert.deepEqual(commands, []);
  }
  for (const invalid of [
    { endpoint: "https://another.example.test" }, { host_id: "other" }, { instance_id: "" },
    { principal: { kind: "tailscale", transport: "tcp", user_id: principalId } },
    { principal: { ...identity.principal, user_id: "different" } }, { principal: { kind: "anonymous", transport: "tailscale" } },
  ]) {
    const { run, commands } = fake([{ ...identity, ...invalid }]);
    await assert.rejects(resolveRemoteRexTarget(config, env, run), /did not match/);
    assert.deepEqual(commands, [whoami]);
  }
});

test("identity or session mismatch prevents launch and close effects", async () => {
  const restarted = { ...identity, instance_id: "instance-2" };
  const launchAfterRestart = fake([identity, sessionView, restarted]);
  await assert.rejects(launchRemoteDetached(target, spec, launchAfterRestart.run), /instance changed/);
  assert.deepEqual(launchAfterRestart.commands, [whoami, view, whoami]);
  const wrongSession = fake([identity, { session_id: "session:other" }]);
  await assert.rejects(launchRemoteDetached(target, spec, wrongSession.run), /session did not match/);
  assert.deepEqual(wrongSession.commands, [whoami, view]);
  const abort = new AbortController();
  const cancelled = fake([identity, sessionView, identity]);
  await assert.rejects(launchRemoteDetached(target, { ...spec, signal: abort.signal }, async (exe, args) => {
    const reply = await cancelled.run(exe, args);
    if (cancelled.commands.length === 3) abort.abort();
    return reply;
  }), { name: "AbortError" });
  assert.deepEqual(cancelled.commands, [whoami, view, whoami]);
  const closeAfterRestart = fake([restarted]);
  await assert.rejects(closeRemoteRexJob(job, closeAfterRestart.run), /instance changed/);
  assert.deepEqual(closeAfterRestart.commands, [whoami]);
});

test("one detached launch uses direct argv, exact session and a kept exit record", async () => {
  const launch = ["api", "call", "-s", session, "session.new_block", JSON.stringify({
    flavor: "com.superlogical.terminal.shell", label: spec.label, idempotency_key: spec.key,
    options: { shell: "none", cwd: spec.cwd, command: spec.argv, exit: { on_completion: false } },
  })];
  const ok = fake([identity, sessionView, identity, { block_id: block }, identity]);
  assert.deepEqual(await launchRemoteDetached(target, spec, ok.run), job);
  assert.deepEqual(ok.commands, [whoami, view, whoami, launch, whoami]);
  for (const failed of [new Error("sensitive stdout/stderr"), { block_id: session }, null]) {
    const ambiguous = fake([identity, sessionView, identity, failed]);
    await assert.rejects(launchRemoteDetached(target, spec, ambiguous.run), (error: unknown) => {
      assert.ok(error instanceof RexLaunchUnconfirmed);
      assert.equal(error.message, "Remote Rex launch unconfirmed; no launch retry or guessed cleanup");
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(ambiguous.commands, [whoami, view, whoami, launch]);
  }
  const changed = fake([identity, sessionView, identity, { block_id: block }, { ...identity, instance_id: "other" }]);
  await assert.rejects(launchRemoteDetached(target, spec, changed.run), (error: unknown) => {
    assert.ok(error instanceof RemoteRexLaunchUnconfirmed);
    assert.equal(error.candidateBlock, block);
    assert.equal(error.key, spec.key);
    assert.deepEqual(error.target, target);
    return true;
  });
  assert.deepEqual(changed.commands, [whoami, view, whoami, launch, whoami]);
});

test("readiness requires a live direct child matching OSC owner PID and name", async () => {
  const record = { owner: { pid: 42, name: "node" }, id: "ready", app: "pi-acp-relay", state: "working" };
  const process = { child: { pid: 42, name: "node" } };
  const call = ["block", "call", "-s", session, "-b", block];
  const reads = [whoami, [...call, "program_status"], [...call, "process"]];
  const ok = fake([identity, { records: [record] }, process, identity]);
  assert.equal(await waitRemoteRexReady(job, new AbortController().signal, ok.run), true);
  assert.deepEqual(ok.commands, [...reads, whoami]);

  for (const [status, state] of [
    [record, { foreground: process.child }],
    [{ ...record, owner: { pid: 43, name: "node" } }, process],
    [{ ...record, owner: { pid: 42, name: "other" } }, process],
    [{ ...record, state: "idle" }, process],
    [{ ...record, id: "other" }, process],
    [{ ...record, app: "other" }, process],
  ]) {
    const wrong = fake([identity, { records: [status] }, state, new Error("server lost")]);
    assert.equal(await waitRemoteRexReady(job, new AbortController().signal, wrong.run), false);
    assert.deepEqual(wrong.commands, [...reads, whoami]);
  }
  const aborted = fake([]);
  assert.equal(await waitRemoteRexReady(job, AbortSignal.abort(), aborted.run), false);
  assert.deepEqual(aborted.commands, []);
});

test("exit needs a numeric wait receipt and the original server instance", async () => {
  const nonzero = Object.assign(new Error("worker failed"), { stdout: '{"exit_code":17}' });
  const wait = ["wait", "-s", session, "--for", "3s", "--json", block];
  const exited = fake([identity, nonzero, identity]);
  assert.deepEqual(await observeRemoteRexExit(job, exited.run), { status: "exited", exitCode: 17 });
  assert.deepEqual(exited.commands, [whoami, wait, whoami]);
  const lost = fake([identity, { exit_code: 0 }, { ...identity, instance_id: "another" }]);
  assert.deepEqual(await observeRemoteRexExit(job, lost.run), { status: "unconfirmed" });
  assert.deepEqual(lost.commands, [whoami, wait, whoami]);
  const invalid = fake([identity, { exit_code: "0" }]);
  assert.deepEqual(await observeRemoteRexExit(job, invalid.run), { status: "unconfirmed" });
  assert.deepEqual(invalid.commands, [whoami, wait]);
});

test("close requests one exact block and requires original-server-wide absence", async () => {
  const close = ["block", "close", "-s", session, block];
  const resolve = ["api", "call", "target.resolve", JSON.stringify({ kinds: ["session"], queries: [block] })];
  const absent = { results: [{ query: block, status: "not_found" }] };
  const ok = fake([identity, new Error("close response lost"), identity, absent, identity]);
  assert.equal(await closeRemoteRexJob(job, ok.run), undefined);
  assert.deepEqual(ok.commands, [whoami, close, whoami, resolve, whoami]);
  const moved = fake([identity, null, identity, { results: [{ query: block, status: "resolved", target: { session_id: "session:elsewhere" } }] }, identity]);
  await assert.rejects(closeRemoteRexJob(job, moved.run), /removal unconfirmed/);
  assert.deepEqual(moved.commands, ok.commands);
  const lost = fake([identity, null, identity, absent, { ...identity, instance_id: "another" }]);
  await assert.rejects(closeRemoteRexJob(job, lost.run), /instance changed/);
  assert.deepEqual(lost.commands, ok.commands);
});
