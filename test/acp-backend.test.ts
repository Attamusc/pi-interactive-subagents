import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import subagentsExtension from "../pi-extension/subagents/index.ts";
import { createAcpBackend, parseAcpProfiles } from "../pi-extension/subagents/acp-backend.ts";
import { getDirectChildCount } from "../pi-extension/subagents/ownership.ts";

const profileName = "fixture";
const remoteCwd = "/private/agent/work";

async function setup(t: TestContext, respond: (socket: Socket, message: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "acp-tools-"));
  const socketPath = join(dir, "worker.sock");
  const requests: any[] = [];
  const peers = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (data) => {
      pending += data;
      for (let index = pending.indexOf("\n"); index >= 0; index = pending.indexOf("\n")) {
        const message = JSON.parse(pending.slice(0, index));
        pending = pending.slice(index + 1);
        requests.push(message);
        respond(socket, message);
      }
    });
  });
  server.listen(socketPath);
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  chmodSync(socketPath, 0o600);
  const config = join(dir, "acp.json");
  writeFileSync(config, JSON.stringify({ fixture: { socket: socketPath, cwd: remoteCwd, timeoutMs: 2_000 } }), { mode: 0o600 });
  return { config, requests, socketPath, get connections() { return connections; } };
}

function parent(config: string) {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const deliveries: { message: any; options: any; retained: number }[] = [];
  let deliver: (delivery: (typeof deliveries)[number]) => void;
  const nextResult = new Promise<(typeof deliveries)[number]>((resolve) => { deliver = resolve; });
  subagentsExtension({
    on(event, handler) { handlers.set(event, handler); },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {},
    sendMessage(message, options) { const delivery = { message, options, retained: getDirectChildCount() }; deliveries.push(delivery); deliver(delivery); },
  } as ExtensionAPI);
  const before = process.env.PI_SUBAGENT_ACP_CONFIG;
  try {
    process.env.PI_SUBAGENT_ACP_CONFIG = config;
    handlers.get("session_start")!({}, { hasUI: false, sessionManager: {} });
  } finally {
    if (before === undefined) delete process.env.PI_SUBAGENT_ACP_CONFIG;
    else process.env.PI_SUBAGENT_ACP_CONFIG = before;
  }
  return {
    call: (tool: string, args: unknown) => tools.get(tool)!.execute("call", args),
    close: () => handlers.get("session_shutdown")!({ reason: "quit" }),
    nextResult,
    deliveries,
  };
}

function send(socket: Socket, frame: object) { socket.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n"); }
function reply(socket: Socket, message: any, result: object) { send(socket, { id: message.id, result }); }
function common(socket: Socket, message: any) {
  if (message.method === "initialize") {
    reply(socket, message, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
  } else if (message.method === "session/new") {
    assert.equal(message.params.cwd, remoteCwd);
    reply(socket, message, { sessionId: "remote-fixture" });
  } else if (message.method === "session/close") reply(socket, message, {});
}

const task = { name: "remote worker", task: "Offline task", acpProfile: profileName };

test("ACP profile configuration accepts only an absolute, bounded socket, cwd, and timeout", () => {
  assert.deepEqual(parseAcpProfiles({ fixture: { socket: "/a/sock", cwd: "/remote" } }).get("fixture"), {
    socket: "/a/sock", cwd: "/remote", timeoutMs: 120_000,
  });
  assert.deepEqual(parseAcpProfiles({ fixture: { command: ["/bin/agent", "acp"], cwd: "/work" } }).get("fixture"), {
    command: ["/bin/agent", "acp"], cwd: "/work", timeoutMs: 120_000,
  });
  for (const entry of [
    { command: ["agent", "acp"], cwd: "/work" },
    { command: ["/bin/agent"], socket: "/tmp/worker.sock", cwd: "/work" },
    { socket: "https://other-host", cwd: "/remote" }, { socket: "/a/sock", cwd: "relative" },
    { socket: "/a/sock", cwd: "/remote", command: "bash" }, { socket: "/a/sock", cwd: "/remote", timeoutMs: 0 },
  ]) assert.throws(() => parseAcpProfiles({ fixture: entry }));
});

test("managed remote profiles bind an explicit trusted endpoint, host, session and pre-provisioned paths", () => {
  const remote = {
    endpoint: "https://worker.invalid/", hostId: "12345678-1111-2222-3333-444444444444", principalId: "418",
    session: "session:33333333-1111-2222-3333-444444444444",
    node: "/opt/node", relay: "/opt/acp-worker.mjs", socketDir: "/tmp/worker-private",
  };
  const target = { command: ["/bin/backend", "acp"], cwd: "/remote/checkout", remote };
  assert.deepEqual(parseAcpProfiles({ remote: target }).get("remote"), {
    ...target, timeoutMs: 120_000, remote: { ...remote, endpoint: "https://worker.invalid" },
  });
  for (const changes of [
    { endpoint: "http://worker.invalid" }, { endpoint: "https://user:pass@worker.invalid" },
    { endpoint: "https://worker.invalid/path" }, { endpoint: "https://worker.invalid/?param=1" },
    { hostId: "label" }, { principalId: undefined }, { session: "current-session" }, { socketDir: "/tmp/with:colon" },
    { relay: "relative.mjs" }, { extra: "unknown" },
  ]) assert.throws(() => parseAcpProfiles({ remote: { ...target, remote: { ...remote, ...changes } } }));
  assert.throws(() => parseAcpProfiles({ remote: { socket: "/tmp/sock", cwd: "/remote", remote } }), /worker command/);
  assert.throws(() => parseAcpProfiles({ remote: { ...target, cwd: "/remote/../remote/checkout" } }), /physical cwd/);
});

test("disposal during a remote create preserves a returned worker receipt", { timeout: 8000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acp-launch-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = { endpoint: "https://fixture.invalid", hostId: "12345678-1111-2222-3333-444444444444",
    principalId: "418", session: "session:33333333-1111-2222-3333-444444444444",
    node: "/bin/node", relay: "/fixture/relay.mjs", socketDir: "/fixture/sockets" };
  const instance = "test-instance";
  const block = "block:88888888-1111-2222-3333-444444444444";
  const executable = join(dir, "rex");
  const config = join(dir, "profiles.json");
  const gate = join(dir, "gate.sock");
  const calls = join(dir, "calls.jsonl");
  writeFileSync(config, JSON.stringify({ race: { command: ["/fixture/agent"], cwd: "/fixture/checkout", remote } }), { mode: 0o600 });
  let releases = 0;
  let notifications = 0;
  const backend = createAcpBackend(() => { notifications++; }, () => () => { releases++; }, config);
  const server = createServer(socket => {
    backend.dispose();
    socket.end("continue");
  }).listen(gate);
  t.after(() => server.close());
  await once(server, "listening");
  writeFileSync(executable, `#!${process.execPath}
const args=process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args.slice(5)) + "\\n");
if (args.includes("whoami")) console.log(${JSON.stringify(JSON.stringify({ endpoint: remote.endpoint, host_id: remote.hostId, instance_id: instance,
    api_revision: 31, principal: { kind: "tailscale", transport: "tailscale", user_id: remote.principalId } }))});
else if (args.includes("session.view")) console.log(${JSON.stringify(JSON.stringify({ session_id: remote.session }))});
else if (args.includes("session.new_block")) require("node:net").createConnection(${JSON.stringify(gate)})
  .on("data", () => console.log(${JSON.stringify(JSON.stringify({ block_id: block }))}));
else process.exit(99);
`, { mode: 0o700 });
  const original = process.env.PI_SUBAGENT_REX_BIN;
  process.env.PI_SUBAGENT_REX_BIN = executable;
  t.after(() => { if (original === undefined) delete process.env.PI_SUBAGENT_REX_BIN; else process.env.PI_SUBAGENT_REX_BIN = original; });

  const launch = await backend.launch({ name: "Race", task: "Never sent", acpProfile: "race" });
  assert.equal(launch.isError, true);
  assert.equal(launch.details.status, "parent_ended_during_launch");
  assert.match(launch.details.id, /^acp-/);
  assert.deepEqual(launch.details.rexJob, { kind: "remote", endpoint: remote.endpoint, hostId: remote.hostId,
    session: remote.session, principalId: remote.principalId, instance, executable, block });
  assert.equal(releases, 1);
  assert.equal(notifications, 0);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").map(line => {
    const args = JSON.parse(line);
    return args[2] === "-s" ? args[4] : args[2] ?? args[0];
  }), ["whoami", "session.view", "whoami", "whoami", "session.view", "whoami", "session.new_block", "whoami"]);
});

test("the ACP catalog inspects a private socket without using its one connection", { timeout: 5_000 }, async (t) => {
  const fixture = await setup(t, () => {});
  const backend = createAcpBackend(() => { throw new Error("unexpected delivery"); }, () => { throw new Error("unexpected reservation"); }, fixture.config);
  assert.deepEqual(backend.catalog(), { entries: [{ name: "fixture", placement: "external-socket", blockers: [] }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.connections, 0);
  assert.doesNotMatch(JSON.stringify(backend.catalog()), /worker\.sock/);
});

test("the existing subagent tool routes only explicit ACP profiles and delivers one correlated result", { timeout: 5_000 }, async (t) => {
  const fixture = await setup(t, (socket, request) => {
    common(socket, request);
    if (request.method === "session/prompt") {
      assert.equal(request.params.prompt[0].text, task.task);
      send(socket, { method: "session/update", params: { sessionId: "remote-fixture", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "offline result\x1b[31m" },
      } } });
      reply(socket, request, { stopReason: "end_turn" });
    }
  });
  const pi = parent(fixture.config);
  t.after(pi.close);
  assert.equal((await pi.call("subagent", { ...task, acpProfile: "unlisted" })).isError, true);
  assert.equal((await pi.call("subagent", { ...task, cwd: "/somewhere-else" })).isError, true);
  for (const agent of ["claude-delegate", "neon-delegate"]) {
    assert.equal((await pi.call("subagent", { ...task, agent })).isError, true);
  }
  chmodSync(fixture.socketPath, 0o666);
  assert.equal((await pi.call("subagent", task)).isError, true);
  assert.deepEqual(fixture.requests, []);
  chmodSync(fixture.socketPath, 0o600);
  const ack = await pi.call("subagent", task);
  assert.equal(ack.details.status, "started");
  assert.equal(pi.deliveries.length, 0);
  assert.equal(getDirectChildCount(), 1);
  assert.equal((await pi.call("subagent", task)).isError, true);
  const delivered = await pi.nextResult;
  assert.equal(delivered.message.customType, "subagent_result");
  assert.equal(delivered.message.details.id, ack.details.id);
  assert.equal(delivered.message.details.sessionId, "remote-fixture");
  assert.equal(delivered.message.details.status, "completed");
  assert.equal(delivered.message.details.sessionClosed, true);
  assert.equal(delivered.message.content.includes("offline result"), true);
  assert.equal(delivered.message.content.includes("\x1b"), false);
  assert.deepEqual(delivered.options, { triggerTurn: true, deliverAs: "followUp" });
  assert.equal(pi.deliveries.length, 1);
  assert.equal(delivered.retained, 1);
  assert.equal(getDirectChildCount(), 0);
});

test("ACP parent cancellation uses a run ID and waits for the remote prompt stop reason", { timeout: 5_000 }, async (t) => {
  let sawPrompt: () => void;
  const prompting = new Promise<void>((resolve) => { sawPrompt = resolve; });
  let requestId: string;
  const fixture = await setup(t, (socket, request) => {
    common(socket, request);
    if (request.method === "session/prompt") { requestId = request.id; sawPrompt(); }
    if (request.method === "session/cancel") send(socket, { id: requestId, result: { stopReason: "cancelled" } });
  });
  const pi = parent(fixture.config);
  t.after(pi.close);
  const { details: { id } } = await pi.call("subagent", task);
  await prompting;
  assert.equal((await pi.call("subagent_terminate", { id })).isError, true);
  assert.equal((await pi.call("subagent_interrupt", { name: task.name })).isError, true);
  const ack = await pi.call("subagent_interrupt", { id });
  assert.equal(ack.details.status, "interrupt_requested");
  assert.equal(pi.deliveries.length, 0);
  assert.equal((await pi.call("subagent_interrupt", { id })).isError, true);
  const delivered = await pi.nextResult;
  assert.equal(delivered.message.details.id, id);
  assert.equal(delivered.message.details.status, "cancelled");
  assert.equal(fixture.requests.filter((request) => request.method === "session/cancel").length, 1);
});

test("a dropped ACP connection reports uncertainty rather than a cancelled or replayed run", { timeout: 5_000 }, async (t) => {
  const fixture = await setup(t, (socket, request) => {
    common(socket, request);
    if (request.method === "session/prompt") socket.end();
  });
  const pi = parent(fixture.config);
  t.after(pi.close);
  const { details: { id } } = await pi.call("subagent", task);
  const delivered = await pi.nextResult;
  assert.equal(delivered.message.details.id, id);
  assert.equal(delivered.message.details.status, "disconnected");
  assert.equal(delivered.message.details.sessionClosed, false);
  assert.doesNotMatch(delivered.message.content, /exit confirmed|cancelled\./);
  assert.match(delivered.message.content, /Check the owning Rex job before attempting another run/);
  assert.equal(fixture.requests.filter((request) => request.method === "session/prompt").length, 1);
});

test("ending the parent session disconnects its ACP run without a late result", { timeout: 5_000 }, async (t) => {
  let sawPrompt: () => void;
  let sawClose: () => void;
  const prompting = new Promise<void>((resolve) => { sawPrompt = resolve; });
  const closed = new Promise<void>((resolve) => { sawClose = resolve; });
  const fixture = await setup(t, (socket, request) => {
    common(socket, request);
    if (request.method === "session/prompt") { socket.once("close", sawClose); sawPrompt(); }
  });
  const pi = parent(fixture.config);
  t.after(pi.close);
  await pi.call("subagent", task);
  await prompting;
  await pi.close();
  await closed;
  assert.equal(getDirectChildCount(), 0);
  assert.deepEqual(pi.deliveries, []);
});
