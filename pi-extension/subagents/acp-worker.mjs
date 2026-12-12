import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, isAbsolute } from "node:path";

const [path, cwd, timeoutArg, executable, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg);
const KILL_GRACE_MS = 250;

function checkCwd() {
  if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) throw new Error();
}

function run() {
  process.exitCode = 1;
  if (!path || !cwd || !executable || ![path, cwd, executable].every(isAbsolute) ||
      Buffer.byteLength(path) > 100 || !/^\d+$/.test(timeoutArg) ||
      timeoutMs < 1 || timeoutMs > 2_147_483_647) return;
  checkCwd();
  const parent = dirname(path);
  const directory = statSync(parent);
  if (realpathSync(parent) !== parent || !directory.isDirectory() || directory.uid !== process.geteuid?.() || (directory.mode & 0o077) !== 0) return;
  process.umask(0o077);

  let socket;
  let child;
  let socketClosed = false;
  let childClosed = false;
  let childOK = false;
  let failed = false;
  let killTimer;
  let reapTimer;
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    if (socket || failed) {
      connection.destroy();
      return;
    }
    socket = connection;
    server.close();
    socket.on("error", abort);
    socket.once("close", () => {
      socketClosed = true;
      settle();
    });
    try {
      checkCwd();
      child = spawn(executable, args, { cwd, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      abort();
      return;
    }
    child.on("error", abort);
    child.stdin.on("error", abort);
    child.stdout.on("error", abort);
    child.once("close", (code, signal) => {
      childClosed = true;
      childOK = code === 0 && signal === null;
      if (!childOK) abort();
      settle();
    });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  server.maxConnections = 1;
  server.on("error", abort);
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  const deadline = setTimeout(abort, timeoutMs);
  try {
    server.listen(path, () => {
      // Rex sees only readiness. ACP bytes and agent stderr never enter the terminal.
      if (process.stdout.isTTY) process.stdout.write("\x1b]7501;state=working:app=pi-acp-relay:id=ready\x1b\\");
    });
  } catch {
    abort();
  }

  function settle() {
    if (childClosed) {
      clearTimeout(killTimer);
      clearTimeout(reapTimer);
    }
    if (!failed && socketClosed && childClosed && childOK) {
      clearTimeout(deadline);
      process.exitCode = 0;
    }
  }

  function abort() {
    if (failed) return;
    failed = true;
    clearTimeout(deadline);
    if (server.listening) server.close();
    socket?.destroy();
    if (!child || childClosed) return;
    child.stdin.destroy();
    child.stdout.destroy();
    // Signal only the owned child, never its process group or descendants.
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      reapTimer = setTimeout(() => child.unref(), KILL_GRACE_MS);
    }, KILL_GRACE_MS);
  }
}

try {
  run();
} catch {
  // Do not log exception text, argv, or protocol bytes to the job owner.
  process.exitCode = 1;
}
