import { execFile } from "node:child_process";
import { posix, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isRexBlockId, RexLaunchUnconfirmed, type RexRun, type RexWorkerExit } from "./rex.ts";

export type RemoteRexConfig = { endpoint: string; hostId: string; principalId: string; session: string; node: string; relay: string; socketDir: string };
export type RemoteRexTarget = { kind: "remote"; endpoint: string; hostId: string; principalId: string; instance: string; session: string; executable: string };
export type RemoteRexJob = RemoteRexTarget & { block: string };

type RemoteAddress = Omit<RemoteRexTarget, "instance">;
const exec = promisify(execFile);
const runRex: RexRun = async (exe, args) => (await exec(exe, args, {
  encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024,
})).stdout;

export function remoteRexEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https:\/\/[a-zA-Z0-9.:[\]-]+\/?$/.test(value)) return;
  try { return new URL(value).origin; } catch { return; }
}

export class RemoteRexLaunchUnconfirmed extends RexLaunchUnconfirmed {
  readonly target: RemoteRexTarget;
  readonly key: string;
  readonly label: string;
  readonly candidateBlock?: string;

  constructor(target: RemoteRexTarget, key: string, label: string, candidateBlock?: string) {
    super("Remote Rex launch unconfirmed; no launch retry or guessed cleanup");
    this.target = target;
    this.key = key;
    this.label = label;
    this.candidateBlock = candidateBlock;
  }
}

function identityToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value);
}

function validateAddress(target: RemoteAddress) {
  if (target.kind !== "remote" || !remoteRexEndpoint(target.endpoint) || !identityToken(target.hostId) || !identityToken(target.principalId)
    || !/^session:[a-zA-Z0-9-]+$/.test(target.session)) {
    throw new Error("Remote Rex requires an explicit HTTPS endpoint, host ID, and session ID");
  }
}

function pinnedArgv(endpoint: string, args: string[]): string[] {
  if (!remoteRexEndpoint(endpoint)) throw new Error("Invalid remote Rex HTTPS endpoint");
  return ["--autostart=false", "--server", endpoint, "--timeout", "3s", ...args];
}

export function remoteRexArgv(target: RemoteRexTarget, args: string[]): string[] {
  return pinnedArgv(target.endpoint, args);
}

async function readReply(target: RemoteAddress, args: string[], run: RexRun) {
  try { return JSON.parse(await run(target.executable, pinnedArgv(target.endpoint, args))); }
  catch { throw new Error("Remote Rex command failed or returned invalid JSON"); }
}

async function readIdentity(target: RemoteAddress, run: RexRun): Promise<string> {
  validateAddress(target);
  const reply = await readReply(target, ["whoami", "--json"], run);
  if (!Number.isSafeInteger(reply?.api_revision) || reply.api_revision < 31
    || remoteRexEndpoint(reply.endpoint) !== remoteRexEndpoint(target.endpoint) || reply.host_id !== target.hostId
    || !identityToken(reply.instance_id) || reply.principal?.kind !== "tailscale" ||
    reply.principal.transport !== "tailscale" || reply.principal.user_id !== target.principalId) {
    throw new Error("Remote Rex server or Tailscale principal did not match the configured target");
  }
  return reply.instance_id;
}

async function verifySession(target: RemoteAddress, run: RexRun): Promise<void> {
  const reply = await readReply(target, ["api", "call", "session.view", JSON.stringify({ session_id: target.session })], run);
  if (reply?.session_id !== target.session) throw new Error("Remote Rex session did not match the configured session ID");
}

export async function resolveRemoteRexTarget(config: RemoteRexConfig, env = process.env, run: RexRun = runRex): Promise<RemoteRexTarget> {
  const configured = env.PI_SUBAGENT_REX_BIN;
  if (configured !== undefined && !isAbsolute(configured)) throw new Error("PI_SUBAGENT_REX_BIN must be an absolute path");
  const executable = configured ?? (env.REX_BIN_DIR && isAbsolute(env.REX_BIN_DIR) ? `${env.REX_BIN_DIR}/rex` : "rex");
  const address: RemoteAddress = { kind: "remote", endpoint: config.endpoint, hostId: config.hostId, principalId: config.principalId, session: config.session, executable };
  const target = { ...address, instance: await readIdentity(address, run) };
  await verifySession(target, run);
  await verifyRemoteRexIdentity(target, run);
  return target;
}

export async function verifyRemoteRexIdentity(target: RemoteRexTarget, run: RexRun = runRex): Promise<void> {
  if (!identityToken(target.instance) || await readIdentity(target, run) !== target.instance) {
    throw new Error("Remote Rex server instance changed; refusing to control the original job");
  }
}

export async function launchRemoteDetached(target: RemoteRexTarget, spec: {
  cwd: string; label: string; key: string; argv: readonly string[]; signal?: AbortSignal;
}, run: RexRun = runRex): Promise<RemoteRexJob> {
  if (!posix.isAbsolute(spec.cwd) || !spec.argv[0] || !posix.isAbsolute(spec.argv[0]) || !/^[a-zA-Z0-9-]{1,128}$/.test(spec.key)) {
    throw new Error("Remote Rex launch requires an absolute cwd and executable and a valid run key");
  }
  spec.signal?.throwIfAborted();
  await verifyRemoteRexIdentity(target, run);
  await verifySession(target, run);
  await verifyRemoteRexIdentity(target, run);
  spec.signal?.throwIfAborted();
  let candidateBlock: string | undefined;
  try {
    const reply = await readReply(target, ["api", "call", "-s", target.session, "session.new_block", JSON.stringify({
      flavor: "com.superlogical.terminal.shell", label: spec.label, idempotency_key: spec.key,
      options: { shell: "none", cwd: spec.cwd, command: spec.argv, exit: { on_completion: false } },
    })], run);
    const block: unknown = reply?.block_id;
    if (!isRexBlockId(block)) throw new Error("Missing remote Rex block receipt");
    candidateBlock = block;
    await verifyRemoteRexIdentity(target, run);
    return { ...target, block };
  } catch {
    throw new RemoteRexLaunchUnconfirmed(target, spec.key, spec.label, candidateBlock);
  }
}

export async function waitRemoteRexReady(job: RemoteRexJob, signal: AbortSignal, run: RexRun = runRex): Promise<boolean> {
  if (!isRexBlockId(job.block)) return false;
  const setup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const args = ["block", "call", "-s", job.session, "-b", job.block];
  try {
    while (!setup.aborted) {
      await verifyRemoteRexIdentity(job, run);
      if (setup.aborted) return false;
      const status = await readReply(job, [...args, "program_status"], run);
      if (setup.aborted) return false;
      const state = await readReply(job, [...args, "process"], run);
      const child = state?.child;
      if (setup.aborted) return false;
      if (Number.isSafeInteger(child?.pid) && child.pid > 0 && typeof child.name === "string" && child.name
        && Array.isArray(status?.records) && status.records.some(record => record?.owner?.pid === child.pid
          && record.owner.name === child.name && record.id === "ready" && record.app === "pi-acp-relay" && record.state === "working")) {
        await verifyRemoteRexIdentity(job, run);
        return !setup.aborted;
      }
      await delay(100, undefined, { signal: setup });
    }
  } catch { /* A read or identity failure cannot establish readiness. */ }
  return false;
}

export async function observeRemoteRexExit(job: RemoteRexJob, run: RexRun = runRex): Promise<RexWorkerExit> {
  try {
    if (!isRexBlockId(job.block)) return { status: "unconfirmed" };
    await verifyRemoteRexIdentity(job, run);
    let stdout: string | undefined;
    try { stdout = await run(job.executable, remoteRexArgv(job, ["wait", "-s", job.session, "--for", "3s", "--json", job.block])); }
    catch (error) { stdout = (error as { stdout?: string } | null)?.stdout; }
    const reply = stdout ? JSON.parse(stdout) : undefined;
    if (!Number.isSafeInteger(reply?.exit_code)) return { status: "unconfirmed" };
    await verifyRemoteRexIdentity(job, run);
    return { status: "exited", exitCode: reply.exit_code };
  } catch { return { status: "unconfirmed" }; }
}

export async function closeRemoteRexJob(job: RemoteRexJob, run: RexRun = runRex): Promise<void> {
  if (!isRexBlockId(job.block)) throw new Error("Remote Rex close requires an exact block ID");
  await verifyRemoteRexIdentity(job, run);
  try { await run(job.executable, remoteRexArgv(job, ["block", "close", "-s", job.session, job.block])); }
  catch { /* Check absence even when the close response is lost. */ }
  await verifyRemoteRexIdentity(job, run);
  // Resolving the block as a session searches the entire server, even after a move.
  const reply = await readReply(job, ["api", "call", "target.resolve", JSON.stringify({ kinds: ["session"], queries: [job.block] })], run);
  await verifyRemoteRexIdentity(job, run);
  const match = Array.isArray(reply?.results) && reply.results.length === 1 ? reply.results[0] : undefined;
  if (match?.query !== job.block || match.status !== "not_found" || match.target != null) {
    throw new Error("Remote Rex block removal unconfirmed");
  }
}
