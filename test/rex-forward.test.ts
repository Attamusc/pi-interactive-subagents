import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { openRemoteRexForward } from "../pi-extension/subagents/rex-forward.ts";
import type { RemoteRexJob } from "../pi-extension/subagents/rex-remote.ts";

function fixture(t: TestContext, mode = "normal") {
  const dir = mkdtempSync(join(tmpdir(), "rex-fwd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = join(dir, "sock");
  const remote = "/private/worker.sock";
  const executable = join(dir, "rex-fake");
  const log = join(dir, "log");
  const state = join(dir, "state");
  const job: RemoteRexJob = { kind: "remote", executable, endpoint: "https://rex.test:12345",
    hostId: "host:test", principalId: "418", instance: "instance-test", session: "session:test", block: "block:job" };
  writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const state = ${JSON.stringify(state)};
const mode = ${JSON.stringify(mode)};
const local = ${JSON.stringify(local)};
const remote = ${JSON.stringify(remote)};
const job = ${JSON.stringify(job)};
fs.appendFileSync(log, JSON.stringify(args) + "\\n");
if (args.includes("whoami")) {
  console.log(JSON.stringify({ endpoint: job.endpoint, api_revision: 999, instance_id: mode === "drift" && fs.existsSync(state + ".changed") ? "instance-replaced" : job.instance,
    host_id: job.hostId, principal: { kind: "tailscale", transport: "tailscale", user_id: job.principalId } }));
} else if (args.includes("forward") && args.includes("ls")) {
  const row = { session_id: job.session, block_id: "block:forward", state: "active", direction: "local", listen: local, connect: remote };
  console.log(JSON.stringify({ forwards: !fs.existsSync(state) ? [] : mode === "duplicate" ? [row, row] : [row] }));
} else if (args.includes("forward") && args.includes("new")) {
  const server = net.createServer();
  process.on("SIGINT", () => {
    fs.appendFileSync(log, JSON.stringify(["SIGINT"]) + "\\n");
    if (mode !== "retain") fs.rmSync(state, { force: true });
    if (mode === "drift") fs.writeFileSync(state + ".changed", "");
    server.close(() => process.exit(0));
  });
  server.listen(local, () => fs.writeFileSync(state, ""));
} else { process.exitCode = 9; }
`, { mode: 0o700 });
  return { job, local, remote, log, dir, state };
}

function commands(log: string): string[][] {
  return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

test("opens exactly one pinned forward and confirms both sides of graceful close", async (t) => {
  const { job, local, remote, log } = fixture(t);
  const abort = new AbortController();
  const forward = await openRemoteRexForward(job, local, remote, abort.signal);
  t.after(() => forward.interrupt());
  assert.equal(forward.block, "block:forward");
  abort.abort();
  const closing = forward.close();
  assert.equal(forward.close(), closing);
  assert.deepEqual(await closing, { status: "removed", block: "block:forward" });
  await assert.rejects(openRemoteRexForward(job, local, remote, new AbortController().signal), /will not reuse/);
  const calls = commands(log);
  const launches = calls.filter((args) => args.includes("new"));
  assert.equal(launches.length, 1);
  assert.ok(launches[0].includes(job.endpoint));
  assert.deepEqual(launches[0].slice(-6), ["forward", "new", "-s", job.session, "-L", `${local}:${remote}`]);
  assert.equal(calls.filter((args) => args[0] === "SIGINT").length, 1);
  assert.ok(calls.slice(calls.findIndex((args) => args[0] === "SIGINT") + 1).some((args) => args.includes("ls")));
});

test("local exit and socket removal alone cannot confirm close", async (t) => {
  const { job, local, remote, log } = fixture(t, "retain");
  const forward = await openRemoteRexForward(job, local, remote, new AbortController().signal);
  assert.deepEqual(await forward.close(), { status: "unconfirmed", block: "block:forward" });
  assert.throws(() => readFileSync(local), { code: "ENOENT" });
  assert.equal(commands(log).filter((args) => args[0] === "SIGINT").length, 1);
});

test("cannot infer removal from a replacement Rex instance", async (t) => {
  const { job, local, remote, log } = fixture(t, "drift");
  const forward = await openRemoteRexForward(job, local, remote, new AbortController().signal);
  assert.deepEqual(await forward.close(), { status: "unconfirmed", block: "block:forward" });
  const calls = commands(log);
  assert.ok(calls.slice(calls.findIndex((args) => args[0] === "SIGINT") + 1).every((args) => args.includes("whoami")));
});

test("duplicate listing fails closed and interrupts the owned client", async (t) => {
  const { job, local, remote, log } = fixture(t, "duplicate");
  await assert.rejects(openRemoteRexForward(job, local, remote, new AbortController().signal), /cleanup unconfirmed/);
  for (let i = 0; i < 50 && existsSync(local); i++) await delay(20);
  assert.equal(existsSync(local), false);
  assert.equal(commands(log).filter((args) => args[0] === "SIGINT").length, 1);
});

test("refuses to let the Rex CLI take over an existing pair", async (t) => {
  const { job, local, remote, log, state } = fixture(t);
  writeFileSync(state, "");
  await assert.rejects(openRemoteRexForward(job, local, remote, new AbortController().signal), /fresh pair/);
  assert.ok(!commands(log).some((args) => args.includes("new")));
});

test("rejects unsafe paths, non-private directories, and occupied paths before CLI calls", async (t) => {
  const { job, local, remote, log, dir } = fixture(t);
  const signal = new AbortController().signal;
  for (const path of ["relative.sock", "/sock:other", "/sock\n"]) {
    await assert.rejects(openRemoteRexForward(job, local, path, signal), /absolute Unix socket paths/);
  }
  chmodSync(dir, 0o755);
  await assert.rejects(openRemoteRexForward(job, local, remote, signal), /private local socket directory/);
  chmodSync(dir, 0o700);
  writeFileSync(local, "keep");
  await assert.rejects(openRemoteRexForward(job, local, remote, signal), /already occupied/);
  assert.equal(readFileSync(local, "utf8"), "keep");
  assert.throws(() => readFileSync(log), { code: "ENOENT" });
});
