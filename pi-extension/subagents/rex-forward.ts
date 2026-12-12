import { execFile, spawn, type ChildProcess } from "node:child_process";
import { lstatSync } from "node:fs";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { remoteRexArgv, verifyRemoteRexIdentity, type RemoteRexJob } from "./rex-remote.ts";

const exec = promisify(execFile);
const startupMs = 5000;
const shutdownMs = 3000;
// A receipt must never reopen a used path after cancellation or a client disconnect.
const attemptedPaths = new WeakMap<RemoteRexJob, Set<string>>();

type Forward = { session_id: string; block_id: string; state: string; direction: string; listen: string; connect: string };

function socketEntry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function validatePaths(local: string, remote: string) {
  if ([local, remote].some((path) => !posix.isAbsolute(path) || /[:\p{Cc}]/u.test(path))) {
    throw new Error("Rex forward requires absolute Unix socket paths without colons or control characters.");
  }
  let parent, entry;
  try {
    parent = socketEntry(posix.dirname(local));
    entry = socketEntry(local);
  } catch { throw new Error("Rex forward could not inspect the local socket location."); }
  if (!parent?.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
    throw new Error("Rex forward requires a private local socket directory owned by this user.");
  }
  if (entry) throw new Error("Rex forward local socket path is already occupied.");
}

function boundedRun(signal: AbortSignal) {
  return async (exe: string, args: string[]) => (await exec(exe, args, {
    encoding: "utf8", timeout: 3000, signal, maxBuffer: 256 * 1024,
  })).stdout;
}

async function listForwards(job: RemoteRexJob, signal: AbortSignal): Promise<Forward[]> {
  const run = boundedRun(signal);
  await verifyRemoteRexIdentity(job, run);
  const reply = JSON.parse(await run(job.executable, remoteRexArgv(job, ["forward", "ls", "-s", job.session, "--json"])));
  if (!Array.isArray(reply?.forwards) || reply.forwards.some((row: unknown) => !row ||
    ["session_id", "block_id", "state", "direction", "listen", "connect"].some((key) =>
      typeof (row as Record<string, unknown>)[key] !== "string" || !(row as Record<string, unknown>)[key]))) {
    throw new Error("Rex forward listing was malformed.");
  }
  await verifyRemoteRexIdentity(job, run);
  return reply.forwards;
}

export async function openRemoteRexForward(job: RemoteRexJob, localSocket: string, remoteSocket: string, signal: AbortSignal): Promise<{
  block: string;
  close(): Promise<{ status: "removed" | "unconfirmed"; block: string }>;
  interrupt(): void;
}> {
  const startup = AbortSignal.any([signal, AbortSignal.timeout(startupMs)]);
  const cancelled = () => new Error("Rex forward startup cancelled.");
  if (signal.aborted) throw cancelled();
  validatePaths(localSocket, remoteSocket);
  const attempted = attemptedPaths.get(job) ?? new Set<string>();
  const localPath = posix.normalize(localSocket);
  if (attempted.has(localPath)) throw new Error("Rex forward will not reuse a previously attempted local socket path.");
  attempted.add(localPath);
  attemptedPaths.set(job, attempted);
  const matchesPair = (row: Forward) => row.session_id === job.session && row.direction === "local" &&
    row.listen === localSocket && row.connect === remoteSocket;
  try {
    // Rex can adopt an old block for the same pair. Only own a fresh forward.
    if ((await listForwards(job, startup)).some(matchesPair)) throw new Error();
    startup.throwIfAborted();
  } catch {
    throw signal.aborted ? cancelled() : new Error("Rex forward preflight could not confirm a fresh pair on the pinned server.");
  }
  validatePaths(localSocket, remoteSocket);

  let child: ChildProcess;
  try {
    child = spawn(job.executable, remoteRexArgv(job, ["forward", "new", "-s", job.session, "-L", `${localSocket}:${remoteSocket}`]), {
      stdio: "ignore",
    });
  } catch { throw new Error("Rex forward client could not be started."); }
  const disconnected = new AbortController();
  let exited = false;
  let interrupted = false;
  function interrupt() {
    if (interrupted || exited) return;
    interrupted = true;
    try { child.kill("SIGINT"); } catch { /* Absence still needs independent evidence. */ }
  }
  child.on("error", () => disconnected.abort());
  child.once("exit", () => {
    exited = true;
    signal.removeEventListener("abort", interrupt);
    disconnected.abort();
  });
  signal.addEventListener("abort", interrupt, { once: true });
  if (signal.aborted) interrupt();
  const ready = AbortSignal.any([startup, disconnected.signal]);

  let block: string;
  try {
    for (;;) {
      ready.throwIfAborted();
      const socket = socketEntry(localSocket);
      if (socket) {
        if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw new Error();
        const rows = await listForwards(job, ready);
        const matches = rows.filter(matchesPair);
        if (matches.length > 1) throw new Error();
        const row = matches[0];
        const current = socketEntry(localSocket);
        ready.throwIfAborted();
        if (row?.state === "active" && current?.isSocket() && current.ino === socket.ino && current.dev === socket.dev) {
          if (!/^block:[a-zA-Z0-9-]+$/.test(row.block_id) || row.block_id === job.block ||
            rows.filter((other) => other.block_id === row.block_id).length !== 1) throw new Error();
          block = row.block_id;
          break;
        }
      }
      await delay(25, undefined, { signal: ready });
    }
  } catch {
    signal.removeEventListener("abort", interrupt);
    interrupt();
    throw new Error(`Rex forward startup ${signal.aborted ? "cancelled" : "could not be confirmed"}; cleanup unconfirmed.`);
  }

  let closing: Promise<{ status: "removed" | "unconfirmed"; block: string }> | undefined;
  return {
    block,
    interrupt,
    close() {
      return closing ??= (async () => {
        signal.removeEventListener("abort", interrupt);
        interrupt();
        const deadline = AbortSignal.timeout(shutdownMs);
        let localGone = false;
        try {
          while (!(localGone = exited && !socketEntry(localSocket))) {
            await delay(25, undefined, { signal: deadline });
          }
        } catch { /* Still check Rex independently. */ }
        let remoteGone = false;
        try {
          const rows = await listForwards(job, AbortSignal.timeout(shutdownMs));
          remoteGone = !rows.some((row) => row.block_id === block || matchesPair(row));
        } catch { /* An unreachable or changed server cannot confirm removal. */ }
        return { status: localGone && remoteGone ? "removed" : "unconfirmed", block };
      })();
    },
  };
}
