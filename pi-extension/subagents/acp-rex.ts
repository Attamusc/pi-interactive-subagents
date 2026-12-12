import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startAcpRun, type AcpOutcome } from "./acp.ts";
import { closeRexChild, launchDetachedRexChild, observeDetachedRexExit, requireRexNode, resolveRexConnection,
  RexLaunchUnconfirmed, rexTaskLabel, type RexHostRef, type RexWorkerExit } from "./rex.ts";
import { closeRemoteRexJob, launchRemoteDetached, observeRemoteRexExit, resolveRemoteRexTarget, waitRemoteRexReady,
  type RemoteRexConfig, type RemoteRexJob } from "./rex-remote.ts";
import { openRemoteRexForward } from "./rex-forward.ts";

export type ManagedAcpProfile = { cwd: string; command: readonly string[]; timeoutMs: number; remote?: RemoteRexConfig };
type WorkerReceipt = RexHostRef | RemoteRexJob;
export type RexAcpOutcome = AcpOutcome & {
  workerExit?: RexWorkerExit;
  forwardCleanup?: { status: "removed" | "unconfirmed"; block?: string };
};
export type AcpRun = {
  result: Promise<RexAcpOutcome>;
  requestCancel(): boolean;
  dispose(): void;
  rexJob?: WorkerReceipt;
  requestClose?: () => Promise<void>;
};

const relay = fileURLToPath(new URL("./acp-worker.mjs", import.meta.url));

export function resolveManagedAcpProfile(profile: ManagedAcpProfile): ManagedAcpProfile {
  // Remote paths are owned and checked by the pinned Rex host and its relay, not by ptah.
  if (profile.remote) return profile;
  try {
    const cwd = realpathSync(profile.cwd);
    const executable = realpathSync(profile.command[0]);
    if (!statSync(cwd).isDirectory() || !statSync(executable).isFile()) throw new Error();
    accessSync(executable, constants.X_OK);
    return { ...profile, cwd, command: [executable, ...profile.command.slice(1)] };
  } catch { throw new Error("Managed ACP checkout or executable is unavailable on this Rex host."); }
}

function waitForSocket(dir: string, socket: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    let watcher: ReturnType<typeof watch>;
    let settled = false;
    function finish(ready: boolean) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      watcher?.close();
      resolve(ready);
    }
    const abort = () => finish(false);
    try {
      watcher = watch(dir, () => { if (existsSync(socket)) finish(true); });
      watcher.once("error", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (existsSync(socket)) finish(true);
    } catch { finish(false); }
  });
}

const uncertain: RexWorkerExit = { status: "unconfirmed" };

export async function launchManagedAcp(profile: ManagedAcpProfile, task: string, id: string, name: string, initialSignal: AbortSignal): Promise<AcpRun> {
  const remote = profile.remote;
  const host = remote ? await resolveRemoteRexTarget(remote) : await resolveRexConnection();
  const node = remote?.node ?? requireRexNode();
  const workerScript = remote?.relay ?? relay;
  initialSignal.throwIfAborted();
  const dir = realpathSync(mkdtempSync("/tmp/pi-acp-"));
  const socket = join(dir, "agent.sock");
  const targetSocket = remote ? join(remote.socketDir, `a-${id.slice(4).replaceAll("-", "").slice(0, 24)}.sock`) : socket;
  const deadline = performance.now() + profile.timeoutMs;
  let rexJob: WorkerReceipt;
  try {
    const spec = {
      key: id, label: rexTaskLabel(name, id.slice(0, 24)), cwd: profile.cwd,
      argv: [node, workerScript, targetSocket, profile.cwd, String(profile.timeoutMs), ...profile.command],
    };
    rexJob = "kind" in host ? await launchRemoteDetached(host, { ...spec, signal: initialSignal }) : await launchDetachedRexChild(host, spec);
  } catch (error) {
    if (remote || !(error instanceof RexLaunchUnconfirmed)) rmdirSync(dir);
    throw error;
  }

  const readyAbort = new AbortController();
  const readyDeadline = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
  const readySignal = AbortSignal.any([readyAbort.signal, readyDeadline, initialSignal]);
  let acp: ReturnType<typeof startAcpRun> | undefined;
  let forward: Awaited<ReturnType<typeof openRemoteRexForward>> | undefined;
  let forwardAttempted = false;
  let cancelled = false;
  let disposed = false;
  let done = false;
  const result = (async (): Promise<RexAcpOutcome> => {
    let ready: boolean;
    if ("kind" in rexJob) {
      ready = false;
      try {
        if (await waitRemoteRexReady(rexJob, readySignal) && !readySignal.aborted) {
          forwardAttempted = true;
          forward = await openRemoteRexForward(rexJob, socket, targetSocket, readySignal);
          ready = !readySignal.aborted;
        }
      } catch { /* Do not retry a worker launch or a forward whose state is uncertain. */ }
    } else {
      ready = await waitForSocket(dir, socket, readySignal);
    }
    const remaining = Math.ceil(deadline - performance.now());
    let outcome: AcpOutcome;
    if (cancelled) {
      outcome = { status: "cancelled", sessionClosed: false, summary: "Cancelled before submitting an ACP prompt." };
    } else if (disposed || initialSignal.aborted) {
      outcome = { status: "disconnected", sessionClosed: false, summary: "Parent stopped before an ACP prompt was submitted." };
    } else if (!ready || remaining <= 0) {
      outcome = { status: readyDeadline.aborted || remaining <= 0 ? "timed_out" : "failed", sessionClosed: false, summary: "Rex worker or private forward readiness was not confirmed; no ACP prompt was submitted." };
    } else {
      acp = startAcpRun({ cwd: profile.cwd, socket, timeoutMs: remaining }, task);
      outcome = await acp.result;
    }
    done = true;
    const [workerExit, forwardCleanup] = await Promise.all([
      disposed || initialSignal.aborted ? uncertain : "kind" in rexJob ? observeRemoteRexExit(rexJob) : observeDetachedRexExit(rexJob),
      !forwardAttempted ? undefined : forward ? forward.close() : { status: "unconfirmed" as const },
    ]);
    if ((remote && !forwardAttempted) ||
        (workerExit.status === "exited" && (!forwardCleanup || forwardCleanup.status === "removed"))) {
      try { rmdirSync(dir); } catch { /* Keep any residual socket or evidence. */ }
    }
    return { ...outcome, workerExit, ...(forwardCleanup && { forwardCleanup }) };
  })();
  return {
    rexJob,
    result,
    requestCancel() {
      if (disposed || cancelled || done || initialSignal.aborted) return false;
      if (acp) return acp.requestCancel();
      cancelled = true;
      readyAbort.abort();
      return true;
    },
    dispose() {
      disposed = true;
      readyAbort.abort();
      acp?.dispose();
      forward?.interrupt();
    },
    async requestClose() {
      if ("kind" in rexJob) await closeRemoteRexJob(rexJob);
      else await closeRexChild(rexJob);
      disposed = true;
      readyAbort.abort();
      acp?.dispose();
      forward?.interrupt();
    },
  };
}
