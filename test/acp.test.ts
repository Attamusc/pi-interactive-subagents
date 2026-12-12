import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { startAcpRun } from "../pi-extension/subagents/acp.ts";

async function fixture(t: TestContext, timeoutMs = 3000) {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  const path = join(dir, "agent.sock");
  const server = createServer();
  let socket: Socket | undefined;
  t.after(async () => {
    socket?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const peer = once(server, "connection");
  server.listen(path);
  await once(server, "listening");
  const run = startAcpRun({ socket: path, cwd: "/remote/repo", timeoutMs }, "test task");
  [socket] = await peer as [Socket];
  const channel = socket;
  const lines = createInterface({ input: channel })[Symbol.asyncIterator]();
  async function next(method: string) {
    const line = await lines.next();
    assert.equal(line.done, false, `expected ${method}`);
    const message = JSON.parse(line.value);
    assert.equal(message.jsonrpc, "2.0");
    if (method === "response") assert.equal(message.method, undefined);
    else assert.equal(message.method, method);
    return message;
  }
  const send = (message: object) => channel.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = (id: number, result: object) => send({ id, result });
  const update = (text: string, sessionId = "s", sessionUpdate = "agent_message_chunk") => send({
    method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } },
  });
  async function initialize(close = true) {
    const init = await next("initialize");
    assert.deepEqual(init.params, { protocolVersion: 1, clientCapabilities: {} });
    reply(init.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: close ? { close: {} } : {} } });
  }
  async function newSession() {
    await initialize();
    const created = await next("session/new");
    assert.deepEqual(created.params, { cwd: "/remote/repo", mcpServers: [] });
    return created.id;
  }
  async function prompt() {
    reply(await newSession(), { sessionId: "s" });
    const request = await next("session/prompt");
    assert.deepEqual(request.params, { sessionId: "s", prompt: [{ type: "text", text: "test task" }] });
    return request.id;
  }
  async function close() {
    const request = await next("session/close");
    assert.deepEqual(request.params, { sessionId: "s" });
    return request.id;
  }
  return { run, channel, lines, send, reply, next, update, initialize, newSession, prompt, close };
}

const options = { timeout: 5000 };

test("collects only same-session assistant text, denies permission and requires a close reply", options, async (t) => {
  const f = await fixture(t);
  const prompt = await f.prompt();
  f.update("other", "s2");
  f.update("thought", "s", "agent_thought_chunk");
  f.update("answer");
  f.send({ id: 91, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t" }, options: [] } });
  assert.deepEqual(await f.next("response"), { jsonrpc: "2.0", id: 91, result: { outcome: { outcome: "cancelled" } } });
  f.send({ id: 92, method: "fs/write_text_file", params: { sessionId: "s", path: "/must-not-write", content: "no" } });
  const unsupported = await f.next("response");
  assert.equal(unsupported.id, 92);
  assert.equal(unsupported.error.code, -32601);
  f.update("!");
  f.reply(prompt, { stopReason: "end_turn" });
  f.reply(await f.close(), {});
  assert.deepEqual(await f.run.result, { status: "completed", sessionId: "s", sessionClosed: true, stopReason: "end_turn", summary: "answer!" });
});

test("does not create a session without advertised close", options, async (t) => {
  const f = await fixture(t);
  await f.initialize(false);
  assert.equal((await f.run.result).status, "failed");
  assert.equal((await f.lines.next()).done, true);
});

test("cancel during session creation closes without submitting a prompt", options, async (t) => {
  const f = await fixture(t);
  const id = await f.newSession();
  assert.equal(f.run.requestCancel(), true);
  assert.equal(f.run.requestCancel(), false);
  f.reply(id, { sessionId: "s" });
  f.reply(await f.close(), {});
  const outcome = await f.run.result;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, undefined);
  assert.equal(outcome.sessionClosed, true);
});

for (const [reason, status] of [["cancelled", "cancelled"], ["end_turn", "completed"]] as const) {
  test(`cancel after submission waits for ${reason} and closes`, options, async (t) => {
    const f = await fixture(t);
    const id = await f.prompt();
    assert.equal(f.run.requestCancel(), true);
    assert.equal(f.run.requestCancel(), false);
    const cancel = await f.next("session/cancel");
    assert.equal(cancel.id, undefined);
    assert.deepEqual(cancel.params, { sessionId: "s" });
    f.reply(id, { stopReason: reason });
    f.reply(await f.close(), {});
    const outcome = await f.run.result;
    assert.equal(outcome.status, status);
    assert.equal(outcome.stopReason, reason);
    assert.equal(outcome.sessionClosed, true);
  });
}

test("cancel that receives no stop reason times out with unknown cleanup", options, async (t) => {
  const f = await fixture(t, 350);
  await f.prompt();
  assert.equal(f.run.requestCancel(), true);
  await f.next("session/cancel");
  const outcome = await f.run.result;
  assert.equal(outcome.status, "timed_out");
  assert.equal(outcome.stopReason, undefined);
  assert.equal(outcome.sessionClosed, false);
});

test("disconnect after prompt completion does not confirm close or lose the answer", options, async (t) => {
  const f = await fixture(t);
  const id = await f.prompt();
  f.update("answer");
  f.reply(id, { stopReason: "end_turn" });
  await f.close();
  f.channel.end();
  assert.deepEqual(await f.run.result, { status: "disconnected", sessionId: "s", sessionClosed: false, stopReason: "end_turn", summary: "answer" });
});

test("close RPC error produces failure with bounded answer, without remote error text", options, async (t) => {
  const f = await fixture(t);
  const id = await f.prompt();
  f.update("a".repeat(20_000));
  f.reply(id, { stopReason: "end_turn" });
  f.send({ id: await f.close(), error: { code: -32603, message: "private remote error" } });
  assert.deepEqual(await f.run.result, { status: "failed", sessionId: "s", sessionClosed: false, stopReason: "end_turn", summary: `${"a".repeat(16_384)}\n[Output truncated]` });
});

test("prompt RPC error still closes the session without exposing remote error text", options, async (t) => {
  const f = await fixture(t);
  f.send({ id: await f.prompt(), error: { code: -32603, message: "private remote error" } });
  f.reply(await f.close(), {});
  assert.deepEqual(await f.run.result, { status: "failed", sessionId: "s", sessionClosed: true, summary: "ACP prompt failed." });
});

test("an update flood closes the transport without confirming remote cleanup", options, async (t) => {
  const f = await fixture(t);
  await f.prompt();
  for (let i = 0; i < 4097; ++i) f.update("ignored", "s2");
  const outcome = await f.run.result;
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.sessionClosed, false);
  assert.match(outcome.summary, /update limit/);
});

test("dispose only closes transport and settles once", options, async (t) => {
  const f = await fixture(t);
  await f.prompt();
  const closed = once(f.channel, "close");
  f.run.dispose();
  f.run.dispose();
  assert.equal(f.run.requestCancel(), false);
  const outcome = await f.run.result;
  assert.equal(outcome.status, "disconnected");
  assert.equal(outcome.sessionClosed, false);
  await closed;
});
