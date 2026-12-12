import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

export type RexConnection = Readonly<{
  executable: string; endpoint: string; instance: string; session: string; parent: string;
}>;
export type RexHostRef = RexConnection & Readonly<{ block: string }>;
export type RexRun = (exe: string, args: string[]) => Promise<string>;
export class RexLaunchUnconfirmed extends Error {}
const exec = promisify(execFile);
const MIN_REX_API_REVISION = 31;
const runRex: RexRun = async (exe, args) => (await exec(exe, args, {
  encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024,
})).stdout;

function socketPath(endpoint: string): string {
  if (isAbsolute(endpoint)) return endpoint;
  const url = new URL(endpoint);
  if (url.protocol !== "unix:" || url.host || url.search || url.hash) throw new Error("Rex subagents require a local Unix socket");
  return fileURLToPath(`file://${url.pathname}`);
}

function id(value: unknown, kind: "block" | "session"): value is string {
  return typeof value === "string" && new RegExp(`^${kind}:[a-zA-Z0-9-]+$`).test(value);
}

export function isRexBlockId(value: unknown): value is string {
  return id(value, "block");
}

function command(target: Pick<RexConnection, "endpoint" | "executable">, args: string[], run: RexRun) {
  return run(target.executable, ["--autostart=false", "--server", target.endpoint, "--timeout", "3s", ...args]);
}

async function identity(target: Pick<RexConnection, "endpoint" | "executable">, run: RexRun) {
  const reply = JSON.parse(await command(target, ["whoami", "--json"], run));
  if (!Number.isSafeInteger(reply.api_revision) || reply.api_revision < MIN_REX_API_REVISION
    || reply.principal?.kind !== "peer" || reply.principal?.transport !== "unix"
    || reply.principal.uid !== process.getuid?.() || socketPath(reply.endpoint) !== socketPath(target.endpoint)
    || typeof reply.instance_id !== "string" || !reply.instance_id) {
    throw new Error(`Rex backend requires a same-user local server with Rex API ${MIN_REX_API_REVISION} or newer`);
  }
  return reply.instance_id as string;
}

export async function resolveRexConnection(env = process.env, run: RexRun = runRex): Promise<RexConnection> {
  const parent = env.REX_BLOCK;
  if (!isRexBlockId(parent)) throw new Error("Run Pi in the Rex block that owns these subagents (REX_BLOCK required)");
  const configured = env.PI_SUBAGENT_REX_BIN;
  if (configured !== undefined && !isAbsolute(configured)) throw new Error("PI_SUBAGENT_REX_BIN must be an absolute path");
  const executable = configured ?? (env.REX_BIN_DIR && isAbsolute(env.REX_BIN_DIR) ? `${env.REX_BIN_DIR}/rex` : "rex");
  let server = env.REX_SERVER;
  let location: { instance_id: string; session_id: string } | undefined;
  if (!server) {
    const reply = JSON.parse(await run(executable, ["--autostart=false", "--timeout", "3s", "whoami", "--json"]));
    if (reply?.block_id !== parent || !id(reply.session_id, "session") || typeof reply.endpoint !== "string" || typeof reply.instance_id !== "string") {
      throw new Error("Rex could not resolve the inherited block on its default server");
    }
    location = reply;
    server = reply.endpoint as string;
  }
  const raw = socketPath(server);
  const socket = join(realpathSync(dirname(raw)), basename(raw));
  // Native Pi 1.8 cannot lstat a Unix socket from an extension. Verify it with the host's stat.
  const format = process.platform === "darwin" ? ["-f", "%HT|%u|%Lp"]
    : process.platform === "linux" ? ["-c", "%F|%u|%a", "--"] : null;
  if (!format) throw new Error("Rex backend requires a macOS or Linux Unix socket");
  const [kind, uid, mode] = (await runRex("/usr/bin/stat", [...format, socket])).trim().split("|");
  if (kind?.toLowerCase() !== "socket" || uid !== String(process.getuid?.()) || !/^[0-7]{3}$/.test(mode ?? "")
    || (Number.parseInt(mode, 8) & 0o077) !== 0) {
    throw new Error("Rex backend requires a private same-user Unix socket");
  }
  const endpoint = pathToFileURL(socket).href.replace(/^file:/, "unix:");
  const target = { executable, endpoint };
  const instance = await identity(target, run);
  const session = await parentSession(target, parent, run);
  if (location && (location.instance_id !== instance || location.session_id !== session)) {
    throw new Error("Rex location changed during discovery; refusing to target the block");
  }
  return { ...target, instance, session, parent };
}

async function parentSession(target: Pick<RexConnection, "endpoint" | "executable">, parent: string, run: RexRun): Promise<string> {
  const view = JSON.parse(await command(target, ["block", "inspect", "-s", parent, parent, "--json"], run));
  if (view.block?.block_id !== parent || view.block.creator_name !== "com.superlogical.terminal" || !id(view.session_id, "session")) {
    throw new Error("Rex parent is not an identifiable terminal block");
  }
  return view.session_id;
}

async function checkInstance(host: RexConnection, run: RexRun) {
  if (await identity(host, run) !== host.instance) throw new Error("Rex server identity changed; refusing to target the old run");
}

export function requireRexNode(path = process.env.PATH ?? ""): string {
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    const node = join(dir, "node");
    try { if (statSync(node).isFile()) { accessSync(node, constants.X_OK); return node; } } catch {}
  }
  throw new Error("Rex subagents require a Node executable on the parent PATH");
}

export function rexTaskLabel(name: string, runId: string): string {
  const title = stripVTControlCharacters(name).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  return `${Array.from(title || "Subagent").slice(0, 100).join("")} [${runId}]`;
}

export async function launchRexChild(host: RexConnection, spec: { cwd: string; label: string; script: string; interactive: boolean }, run: RexRun = runRex): Promise<RexHostRef> {
  await checkInstance(host, run);
  if (!isAbsolute(spec.cwd) || !isAbsolute(spec.script)) throw new Error("Rex child requires an absolute working directory and launch script");
  if (await parentSession(host, host.parent, run) !== host.session) throw new Error("Rex parent moved before launch");
  try {
    const argv = spec.interactive
      ? ["split", "-b", host.parent, "--split=right", "-s", host.session, "--focus=false", "--keep-open",
        "--shell=none", "-c", spec.cwd, "--label", spec.label, "--json", "--", "/bin/bash", spec.script]
      : ["api", "call", "-s", host.session, "session.new_window", JSON.stringify({
        focus: false,
        window_label: spec.label,
        layout: { block: {
          flavor: "com.superlogical.terminal.shell", label: spec.label,
          options: { shell: "none", cwd: spec.cwd, command: ["/bin/bash", spec.script], exit: { on_completion: false } },
        } },
      })];
    const reply = JSON.parse(await command(host, argv, run));
    if (!Array.isArray(reply.block_ids) || reply.block_ids.length !== 1 || !id(reply.block_ids[0], "block") || reply.block_ids[0] === host.parent) {
      throw new Error("ambiguous Rex launch reply");
    }
    return { ...host, block: reply.block_ids[0] };
  } catch (error) {
    throw new RexLaunchUnconfirmed(`Rex launch unconfirmed for ${spec.label} in ${host.session}; no launch retry or guessed cleanup`, { cause: error });
  }
}

export async function launchDetachedRexChild(host: RexConnection, spec: {
  cwd: string; label: string; key: string; argv: readonly string[];
}, run: RexRun = runRex): Promise<RexHostRef> {
  if (!isAbsolute(spec.cwd) || !spec.argv[0] || !isAbsolute(spec.argv[0]) || !/^[a-zA-Z0-9-]{1,128}$/.test(spec.key)) {
    throw new Error("Detached Rex launch requires a configured cwd, executable, and run key");
  }
  await checkInstance(host, run);
  if (await parentSession(host, host.parent, run) !== host.session) throw new Error("Rex parent moved before launch");
  try {
    const reply = JSON.parse(await command(host, ["api", "call", "-s", host.session, "session.new_block", JSON.stringify({
      flavor: "com.superlogical.terminal.shell", label: spec.label, idempotency_key: spec.key,
      options: { shell: "none", cwd: spec.cwd, command: spec.argv, exit: { on_completion: false } },
    })], run));
    if (!id(reply.block_id, "block") || reply.block_id === host.parent) throw new Error("ambiguous Rex launch reply");
    return { ...host, block: reply.block_id };
  } catch (error) {
    throw new RexLaunchUnconfirmed(`Detached Rex launch unconfirmed for ${spec.label} in ${host.session}; no launch retry or guessed cleanup`, { cause: error });
  }
}

function checkChild(host: RexHostRef) {
  if (!id(host.block, "block") || host.block === host.parent) throw new Error("Refusing to control a Rex block without a distinct child ID");
}

export type RexWorkerExit = { status: "exited"; exitCode: number } | { status: "unconfirmed" };

export async function observeDetachedRexExit(host: RexHostRef, run: RexRun = runRex): Promise<RexWorkerExit> {
  try {
    checkChild(host);
    await checkInstance(host, run);
    let stdout: string | undefined;
    try { stdout = await command(host, ["wait", "-s", host.session, "--for", "3s", "--json", host.block], run); }
    catch (error) {
      // The CLI uses the worker's exit code as its own, including nonzero exits.
      stdout = (error as { stdout?: string }).stdout;
    }
    const reply = stdout ? JSON.parse(stdout) : undefined;
    if (!Number.isSafeInteger(reply?.exit_code)) return { status: "unconfirmed" };
    await checkInstance(host, run);
    return { status: "exited", exitCode: reply.exit_code };
  } catch { return { status: "unconfirmed" }; }
}

export type RexBlockObservation = { wrapperPid: number; blocked?: "permission" | "auth" | "question" | "unknown" };

export async function observeRexBlock(host: RexHostRef, wrapperPid: number, run: RexRun = runRex): Promise<RexBlockObservation | undefined> {
  checkChild(host);
  await checkInstance(host, run);
  const args = ["block", "call", "-s", host.session, "-b", host.block];
  const [processReply, statusReply] = await Promise.all([
    command(host, [...args, "process"], run), command(host, [...args, "program_status"], run),
  ]);
  await checkInstance(host, run);
  const state = JSON.parse(processReply);
  const status = JSON.parse(statusReply);
  // Rex attributes PTY status to the foreground Bash wrapper, even when Pi wrote the bytes.
  if (state.child?.pid !== wrapperPid || state.child.user_id !== process.getuid?.()
    || !Array.isArray(status.records)) return undefined;
  const report = status.records.find(record => record?.owner?.pid === wrapperPid && record.app === "pi" && !record.id);
  if (!report) return undefined;
  if (report.state !== "blocked") return { wrapperPid };
  const kind = report.kind;
  return { wrapperPid, blocked: kind === "permission" || kind === "auth" || kind === "question" ? kind : "unknown" };
}

export async function sendRexEscape(host: RexHostRef, run: RexRun = runRex): Promise<void> {
  checkChild(host);
  await checkInstance(host, run);
  await command(host, ["send-key", "-s", host.session, "-b", host.block, "escape"], run);
}

export async function isRexBlockAbsent(host: RexHostRef, run: RexRun = runRex): Promise<boolean> {
  checkChild(host);
  await checkInstance(host, run);
  // Resolving a block ID as a session searches the entire server, even after a tab moves.
  const query = JSON.stringify({ kinds: ["session"], queries: [host.block] });
  const reply = JSON.parse(await command(host, ["api", "call", "target.resolve", query], run));
  await checkInstance(host, run);
  const match = Array.isArray(reply.results) && reply.results.length === 1 ? reply.results[0] : undefined;
  return match?.query === host.block && match.status === "not_found" && match.target == null;
}

export async function closeRexChild(host: RexHostRef, run: RexRun = runRex): Promise<void> {
  checkChild(host);
  await checkInstance(host, run);
  let cause: unknown;
  try { await command(host, ["block", "close", "-s", host.session, host.block], run); }
  catch (error) { cause = error; }
  // A missing-block error is also returned for a moved tab. Do not retry the close.
  if (!await isRexBlockAbsent(host, run)) throw new Error(`Rex block ${host.block} removal unconfirmed`, { cause });
}
