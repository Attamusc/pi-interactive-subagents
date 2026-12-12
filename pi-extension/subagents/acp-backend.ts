import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { startAcpRun, type AcpProfile } from "./acp.ts";
import { launchManagedAcp, resolveManagedAcpProfile, type AcpRun, type ManagedAcpProfile } from "./acp-rex.ts";
import { RexLaunchUnconfirmed } from "./rex.ts";
import { RemoteRexLaunchUnconfirmed, remoteRexEndpoint, type RemoteRexConfig } from "./rex-remote.ts";
import type { AcpCatalogEntry } from "./capabilities.ts";

const MAX_CONFIG_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const CONTROLS = /[\x00-\x1f\x7f-\x9f]/;
const UNSAFE_OUTPUT = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const RUN_PREFIX = "acp-";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function absolutePath(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && posix.isAbsolute(value) && !CONTROLS.test(value) && Buffer.byteLength(value) <= maxBytes;
}

type TargetProfile = AcpProfile | ManagedAcpProfile;

function dispatchSlot(profile: TargetProfile): string {
  return "command" in profile ? `cwd:${profile.remote?.hostId ?? "local"}:${profile.cwd}` : `socket:${profile.socket}`;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function parseRemoteRex(value: unknown): RemoteRexConfig {
  const invalid = () => new Error("Remote ACP requires a pinned HTTPS Rex endpoint, host ID, Tailscale principal ID and exact session, plus pre-provisioned absolute node, relay and private socket directory paths.");
  if (!record(value) || Object.keys(value).some(key => !["endpoint", "hostId", "principalId", "session", "node", "relay", "socketDir"].includes(key))) throw invalid();
  const { hostId, principalId, session, node, relay, socketDir } = value;
  const endpoint = remoteRexEndpoint(value.endpoint);
  if (!endpoint || endpoint.length > 512 || typeof hostId !== "string" || !UUID.test(hostId) ||
      typeof principalId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(principalId) ||
      typeof session !== "string" || !session.startsWith("session:") || !UUID.test(session.slice(8)) ||
      !absolutePath(node, 4096) || !absolutePath(relay, 4096) ||
      !absolutePath(socketDir, 68) || socketDir.includes(":")) throw invalid();
  return { endpoint, hostId, principalId, session, node, relay, socketDir };
}

export function parseAcpProfiles(value: unknown): Map<string, TargetProfile> {
  if (!record(value) || Object.keys(value).length > 32) throw new Error("Expected at most 32 ACP profiles.");
  const profiles = new Map<string, TargetProfile>();
  for (const [name, entry] of Object.entries(value)) {
    if (!PROFILE_NAME.test(name) || !record(entry) || Object.keys(entry).some((key) => !["socket", "command", "cwd", "timeoutMs", "remote"].includes(key))) {
      throw new Error("Invalid ACP profile name or fields.");
    }
    const { socket, command, cwd, remote, timeoutMs = DEFAULT_TIMEOUT_MS } = entry;
    if (!absolutePath(cwd, 4096) || typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) ||
        timeoutMs < 1_000 || timeoutMs > 900_000 || (socket === undefined) === (command === undefined)) {
      throw new Error("ACP profiles need an absolute cwd, a timeout from 1000 to 900000 ms, and exactly one of socket or command.");
    }
    if (command !== undefined) {
      if (!Array.isArray(command) || !absolutePath(command[0], 4096) || command.length > 32 ||
          command.some(arg => typeof arg !== "string" || CONTROLS.test(arg) || Buffer.byteLength(arg) > 4096)) {
        throw new Error("Managed ACP profiles need a bounded argv with an absolute executable.");
      }
      if (remote !== undefined && (posix.normalize(cwd) !== cwd || (cwd !== "/" && cwd.endsWith("/")))) {
        throw new Error("Managed remote ACP requires a normalized physical cwd.");
      }
      profiles.set(name, { command, cwd, timeoutMs, ...(remote !== undefined && { remote: parseRemoteRex(remote) }) });
    } else {
      if (remote !== undefined) throw new Error("A remote Rex profile must declare a worker command, not a pre-provisioned socket.");
      if (!absolutePath(socket, 100)) throw new Error("ACP socket path must be absolute.");
      profiles.set(name, { socket, cwd, timeoutMs });
    }
  }
  return profiles;
}

function loadAcpProfiles(path: string | undefined): Map<string, TargetProfile> {
  if (path === undefined) return new Map();
  if (!absolutePath(path, 4096)) throw new Error("PI_SUBAGENT_ACP_CONFIG must name an absolute local file.");
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0 || stat.size > MAX_CONFIG_BYTES) {
        throw new Error("Invalid profile file.");
      }
      return parseAcpProfiles(JSON.parse(readFileSync(fd, "utf8")));
    } finally { closeSync(fd); }
  } catch {
    throw new Error("Cannot load ACP profiles. Use a private, user-owned JSON file with valid profiles.");
  }
}

function privateSocket(path: string): boolean {
  try {
    const socket = lstatSync(path);
    const parent = lstatSync(dirname(path));
    const uid = process.geteuid?.();
    return socket.isSocket() && socket.uid === uid && (socket.mode & 0o077) === 0 &&
      parent.isDirectory() && parent.uid === uid && (parent.mode & 0o077) === 0;
  } catch { return false; }
}

function rejected(text: string) {
  return { content: [{ type: "text" as const, text }], details: { backend: "acp", error: text }, isError: true };
}

export function createAcpBackend(
  sendMessage: ExtensionAPI["sendMessage"],
  retain: () => () => void,
  configPath: string | undefined = process.env.PI_SUBAGENT_ACP_CONFIG,
) {
  const runs = new Map<string, { name: string; slot: string; run?: AcpRun; abort: AbortController; release: () => void }>();
  const uncertain = new Set<string>();
  let profiles: Map<string, TargetProfile> | undefined;
  let disposed = false;
  function slotBlocker(slot: string): string | undefined {
    if (uncertain.has(slot)) return "A previous Rex job for this checkout has unconfirmed state. Inspect that job before retrying.";
    if ([...runs.values()].some((entry) => entry.slot === slot)) return "An ACP run already owns this target in the parent.";
  }
  return {
    catalog(): { entries: AcpCatalogEntry[]; notice?: string } {
      if (disposed) return { entries: [], notice: "The ACP parent session is closing." };
      try { profiles ??= loadAcpProfiles(configPath); }
      catch { return { entries: [], notice: "ACP profiles could not be loaded; no profile was tested." }; }
      const entries: AcpCatalogEntry[] = [];
      for (const [name, configured] of profiles) {
        const managed = "command" in configured;
        const placement = managed ? configured.remote ? "rex-remote" : "rex-local" : "external-socket";
        const blockers: string[] = [];
        try {
          const profile = managed ? resolveManagedAcpProfile(configured) : configured;
          const occupied = slotBlocker(dispatchSlot(profile));
          if (occupied) blockers.push(occupied);
          if ("socket" in profile && !privateSocket(profile.socket)) blockers.push("The configured local socket is unavailable or not private.");
        } catch { blockers.push("Managed ACP checkout or executable is unavailable on this Rex host."); }
        entries.push({ name, placement, blockers });
      }
      return { entries };
    },
    async launch(params: { name: string; task: string; acpProfile?: string }) {
      if (disposed) return rejected("The parent session is closing.");
      if (Object.keys(params).some((key) => !["name", "task", "acpProfile"].includes(key))) {
        return rejected("ACP dispatch accepts only name, task, and acpProfile. Configure the agent and workspace on the host.");
      }
      const { name: displayName, task, acpProfile } = params;
      const name = displayName.trim();
      if (!name || name.length > 128 || CONTROLS.test(displayName) || !task.trim() || Buffer.byteLength(task) > 65_536) {
        return rejected("ACP dispatch needs a display name of 1–128 characters and a nonblank task of at most 64 KiB.");
      }
      try { profiles ??= loadAcpProfiles(configPath); }
      catch (error) { return rejected((error as Error).message); }
      const configured = acpProfile && profiles.get(acpProfile);
      if (!configured) return rejected("No such configured ACP profile. No connection was made.");
      let profile: TargetProfile;
      try { profile = "command" in configured ? resolveManagedAcpProfile(configured) : configured; }
      catch (error) { return rejected((error as Error).message); }
      const slot = dispatchSlot(profile);
      const occupied = slotBlocker(slot);
      if (occupied) return rejected(occupied);
      if ("socket" in profile && !privateSocket(profile.socket)) {
        return rejected("The ACP socket is unavailable or not private. Check the configured Rex forward.");
      }

      const id = RUN_PREFIX + randomUUID();
      const started = Date.now();
      const entry = { name, slot, abort: new AbortController(), release: retain(), run: undefined as AcpRun | undefined };
      runs.set(id, entry);
      let run: AcpRun;
      try {
        run = "command" in profile ? await launchManagedAcp(profile, task, id, name, entry.abort.signal) : startAcpRun(profile, task);
        entry.run = run;
      } catch (error) {
        if (runs.delete(id)) entry.release();
        if (error instanceof RexLaunchUnconfirmed) uncertain.add(slot);
        if (error instanceof RemoteRexLaunchUnconfirmed) {
          const { target, key, label, candidateBlock } = error;
          const note = `Check remote Rex session ${target.session} for "${label}" before retrying.`;
          const rejection = rejected(`${error.message}. ${note}`);
          return { ...rejection, details: { ...rejection.details, id, status: "launch_unconfirmed",
            remoteLaunch: { target, key, label, candidateBlock } } };
        }
        return rejected((error as Error).message);
      }
      const rexJob = run.rexJob;
      if (disposed || entry.abort.signal.aborted) {
        run.dispose();
        const rejection = rejected("The parent session ended during ACP launch." +
          (rexJob ? ` Inspect Rex block ${rexJob.block} in ${rexJob.session}; exit was not confirmed.` : ""));
        return { ...rejection, details: { ...rejection.details, id, name, profile: acpProfile,
          status: "parent_ended_during_launch", ...(rexJob && { rexJob }) } };
      }
      void run.result.then((outcome) => {
        if (!runs.delete(id) || disposed) return;
        const { workerExit, forwardCleanup } = outcome;
        const uncertainCleanup = !!rexJob && (workerExit?.status !== "exited" || forwardCleanup?.status === "unconfirmed");
        if (uncertainCleanup) uncertain.add(slot);
        const status = outcome.status.replaceAll("_", " ");
        const summary = outcome.summary.replace(/\r\n/g, "\n").replace(UNSAFE_OUTPUT, "");
        const sessionNote = outcome.sessionClosed ? "ACP session close confirmed." : "ACP session close not confirmed.";
        const workerNote = workerExit?.status === "exited" ? ` Rex worker exited (${workerExit.exitCode}).` :
          rexJob ? " Rex worker exit unconfirmed." : "";
        const forwardNote = forwardCleanup?.status === "removed" ? " Rex forward removed." :
          forwardCleanup ? " Rex forward cleanup unconfirmed." : "";
        const recovery = outcome.status === "disconnected" || outcome.status === "timed_out" ||
          uncertainCleanup ? " Check the owning Rex job before attempting another run." : "";
        try {
          sendMessage({
            customType: "subagent_result",
            content: `ACP subagent "${name}": ${status}. ${sessionNote}${workerNote}${forwardNote}${recovery}\n\n${summary}`,
            display: true,
            details: {
              backend: "acp", id, name, profile: acpProfile, status: outcome.status,
              sessionId: outcome.sessionId, stopReason: outcome.stopReason, sessionClosed: outcome.sessionClosed,
              ...(rexJob && { rexJob, workerExit }), ...(forwardCleanup && { forwardCleanup }),
              elapsed: Math.floor((Date.now() - started) / 1000),
            },
          }, { triggerTurn: true, deliverAs: "followUp" });
        } catch { /* The parent was invalidated before delivery. */ }
        finally { entry.release(); }
      });
      return {
        content: [{ type: "text" as const, text: `ACP subagent "${name}" queued. The result will arrive asynchronously.\n\nID: ${id}${rexJob ? `\nRex block: ${rexJob.block}` : ""}` }],
        details: { backend: "acp", id, name, profile: acpProfile, status: "started", ...(rexJob && { rexJob }) },
      };
    },
    control({ id, name }: { id?: string; name?: string }, operation: "interrupt" | "terminate") {
      const requestedId = id?.trim();
      if (!requestedId) {
        if ([...runs.values()].some((entry) => entry.name === name?.trim())) {
          return rejected("Use the exact ID from the ACP launch acknowledgement.");
        }
        return undefined;
      }
      if (!requestedId.startsWith(RUN_PREFIX)) return undefined;
      const entry = runs.get(requestedId);
      if (!entry) return rejected("No active ACP run with that ID.");
      const run = entry.run;
      if (!run) return rejected("ACP launch does not yet have a worker receipt.");
      if (operation === "terminate") {
        if (!run.requestClose) return rejected("Use the owning Rex job to stop this pre-provisioned worker.");
        return run.requestClose().then(() => ({
          content: [{ type: "text" as const, text: "Rex confirmed block removal; worker process exit is not confirmed." }],
          details: { backend: "acp", id: requestedId, rexJob: run.rexJob, status: "terminate_requested" },
        }), () => rejected("Rex could not confirm that the worker block was closed. Inspect its receipt."));
      }
      if (!run.requestCancel()) return rejected("Cancellation is already requested or the ACP turn has finished.");
      return {
        content: [{ type: "text" as const, text: `Cancellation requested for ACP subagent "${entry.name}". This does not confirm remote cancellation or process exit.` }],
        details: { backend: "acp", id: requestedId, name: entry.name, status: "interrupt_requested" },
      };
    },
    dispose() {
      disposed = true;
      for (const { abort, run, release } of runs.values()) {
        abort.abort();
        run?.dispose();
        release();
      }
      runs.clear();
    },
  };
}
