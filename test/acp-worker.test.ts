import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../pi-extension/subagents/acp-worker.mjs", import.meta.url));

function fixture(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-worker-")));
  const path = join(cwd, "run.sock");
  const marker = join(cwd, "agent-started");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { cwd, path, marker };
}

function start(t: TestContext, path: string, cwd: string, timeout: number, source: string) {
  const child = spawn(process.execPath, [worker, path, cwd, String(timeout), process.execPath, "-e", source], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: Buffer[] = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => output.push(chunk));
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  });
  return { child, closed, output };
}

async function waitForSocket(path: string, child: ReturnType<typeof start>["child"]) {
  for (let i = 0; i < 200; i++) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSocket()) {
      assert.equal(stat.mode & 0o077, 0);
      return;
    }
    assert.equal(child.exitCode, null, "worker exited before binding");
    await sleep(10);
  }
  assert.fail("worker did not bind");
}

test("relays binary bytes through one private socket and waits for agent close", async (t) => {
  const { cwd, path, marker } = fixture(t);
  const { child, closed, output } = start(t, path, cwd, 3000, `
    process.stderr.write("agent output must not appear in the worker logs");
    process.stdin.pipe(process.stdout, { end: false });
    process.stdin.on("end", () => {
      process.stdout.end();
      setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "finished"), 100);
    });
  `);
  await waitForSocket(path, child);
  const connection = createConnection(path);
  t.after(() => connection.destroy());
  await once(connection, "connect");
  const response: Buffer[] = [];
  connection.on("data", (chunk) => response.push(chunk));
  const disconnected = once(connection, "close");
  const payload = Buffer.from([0, 255, 10, 13, 128]);
  connection.end(payload);
  assert.deepEqual(await disconnected, [false]);
  assert.deepEqual(Buffer.concat(response), payload);
  const second = createConnection(path);
  t.after(() => second.destroy());
  await assert.rejects(once(second, "connect"), { code: "ENOENT" });
  assert.deepEqual(await closed, [0, null]);
  assert.ok(lstatSync(marker).isFile());
  assert.deepEqual(output, []);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
});

test("missing cwd fails before binding or spawning", async (t) => {
  const { cwd, path, marker } = fixture(t);
  const { closed, output } = start(t, path, join(cwd, "missing"), 3000,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected spawn")`);
  assert.deepEqual(await closed, [1, null]);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(marker, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(output, []);
});

test("a non-private socket directory cannot start a worker", async (t) => {
  const { cwd, path, marker } = fixture(t);
  chmodSync(cwd, 0o755);
  const { closed } = start(t, path, cwd, 3000,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected spawn")`);
  assert.deepEqual(await closed, [1, null]);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(marker, { throwIfNoEntry: false }), undefined);
});

test("no connection times out without starting the agent", { timeout: 4000 }, async (t) => {
  const { cwd, path, marker } = fixture(t);
  const { child, closed, output } = start(t, path, cwd, 500,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected spawn")`);
  await waitForSocket(path, child);
  assert.deepEqual(await closed, [1, null]);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(marker, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(output, []);
});
