import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  parseAgentDefinition as parseSharedAgentDefinition,
  resolveAgentLaunchIntent,
  selectAgentDefinition,
  claudeJobCapabilities,
  createAgentRunState,
  reduceAgentRunEvidence,
  projectAgentRunStatus,
  projectAgentRunCompletion,
  type AgentRunState,
  type AgentRunEvidence,
  type DefinitionOrigin,
  type AgentRunCompletion,
  type AgentLaunchIntent,
  type NormalizedAgentDefinition,
} from "pi-agent-execution";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { shellEscape } from "./shell.ts";
import { resolveNativeSkills } from "./native-skills.ts";
import { prepareNativeJob, buildNativeCaptureCommand, readNativeCapture, readNativePartialCapture, probeNativeEntry, type NativeEntryProof, type NativeCapturePaths } from "./native-job.ts";
import { closeRexChild, isRexBlockAbsent, isRexBlockId, launchRexChild, observeRexBlock, requireRexNode, resolveRexConnection, rexTaskLabel, RexLaunchUnconfirmed, sendRexEscape, type RexBlockObservation, type RexConnection, type RexHostRef } from "./rex.ts";

import {
  getNewEntries,
  seedSubagentSessionFile,
} from "./session.ts";
import {
  type StatusSnapshot,
  type SubagentStatusState,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  forceStatusFinishing,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
import { buildVisibleCompletionPaths, buildVisibleWrapperCommand, readWrapperStartRecord } from "./completion.ts";
import { observeRexNativeExit } from "./rex-native.ts";
import { prepareDelegatedJob, readDelegatedResult } from "./delegated-job.ts";
import {
  confirmRexProcessesGone,
  createVisibleCompletionState,
  observeVisibleCompletion,
  recordVisibleControl,
  waitForVisibleCompletion,
  type RexProcessProof,
  type VisibleCompletionState,
} from "./completion-watch.ts";
import { getDirectChildCount, notifyDirectChildCount, setDirectChildCountProvider } from "./ownership.ts";
import { createAcpBackend } from "./acp-backend.ts";
import { buildSubagentCatalog, canUseRestrictedClaudeOnRex } from "./capabilities.ts";
import {
  RESUME_POLICY_ENV,
  RESUME_POLICY_RESTORE_ENV,
  readResumePolicy,
  serializeLaunchPolicySeed,
  type LaunchPolicySeed,
  type ResumePolicy,
} from "./resume-policy.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

let moduleAbortController: AbortController;

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort("extension_reload");
  moduleAbortController = new AbortController();
  (globalThis as any)[POLL_ABORT_KEY] = moduleAbortController;
}

function ensureModuleAbortController(): AbortController {
  if (moduleAbortController.signal.aborted) {
    moduleAbortController = new AbortController();
    (globalThis as any)[POLL_ABORT_KEY] = moduleAbortController;
  }
  return moduleAbortController;
}

function abortModulePolls(reason: string): void {
  moduleAbortController.abort(reason);
}

function getModuleAbortSignal(): AbortSignal {
  return moduleAbortController.signal;
}

const SubagentParams = Type.Object({
  name: Type.String({ description: "Display name for the subagent" }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  acpProfile: Type.Optional(Type.String({
    description: "Use an explicitly configured ACP worker. With this option, provide only name and task; do not combine with a native role or runtime overrides.",
  })),
  agent: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Agent name to load defaults from (e.g. 'worker', 'scout', 'reviewer'). Reads ~/.pi/agent/agents/<name>.md for model, tools, skills.",
    }),
  ),
  systemPrompt: Type.Optional(
    Type.String({ description: "Appended to system prompt (role instructions)" }),
  ),
  model: Type.Optional(
    Type.String({ description: "Nonblank model override. Blank values inherit the agent default." }),
  ),
  skills: Type.Optional(
    Type.String({ description: "Nonblank comma-separated skills. Blank values inherit the agent default." }),
  ),
  tools: Type.Optional(
    Type.String({ description: "Nonblank comma-separated tools. Blank values inherit the agent default." }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Nonblank working directory for the sub-agent. Blank values inherit the agent default. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
  fork: Type.Optional(
    Type.Boolean({
      description:
        "Force the full-context fork mode for this spawn. The sub-agent inherits the current session conversation, overriding any agent frontmatter session-mode.",
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description:
        "Mark the subagent as interactive (long-running, user drives the conversation in its own pane). When true, the main session is not woken by status transitions (stalled/recovered) for this subagent. If omitted, falls back to the agent's `interactive` frontmatter, otherwise the inverse of `auto-exit` (agents that auto-exit are autonomous and get stall pings; agents that don't are interactive and stay quiet).",
    }),
  ),
}, { additionalProperties: false });

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

interface AgentDefaults {
  definition: NormalizedAgentDefinition;
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  denyTools?: string;
  spawning?: boolean;
  autoExit?: boolean;
  interactive?: boolean;
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/** Tools that are gated by `spawning: false` */
const SPAWNING_TOOLS = new Set([
  "subagent",
  "subagent_interrupt",
  "subagent_terminate",
  "subagents_list",
  "subagent_capabilities",
  "subagent_resume",
]);

/**
 * Resolve the effective set of denied tool names from agent defaults.
 * `spawning: false` expands to all SPAWNING_TOOLS.
 * `deny-tools` adds individual tool names on top.
 */
function resolveDenyTools(agentDefs: AgentDefaults | null): Set<string> {
  const denied = new Set<string>();
  if (!agentDefs) return denied;

  // spawning: false → deny all spawning tools
  if (agentDefs.spawning === false) {
    for (const t of SPAWNING_TOOLS) denied.add(t);
  }

  // deny-tools: explicit list
  if (agentDefs.denyTools) {
    for (const t of agentDefs.denyTools
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      denied.add(t);
    }
  }

  return denied;
}

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function metadataString(metadata: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function metadataBoolean(metadata: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = metadata[key];
  return typeof value === "boolean" ? value : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  return value === "standalone" || value === "lineage-only" || value === "fork" ? value : undefined;
}

class AgentDefinitionParseError extends Error {
  constructor(diagnostics: readonly { path: string; location?: { line: number; column: number }; message: string }[]) {
    super(diagnostics.map((diagnostic) => {
      const location = diagnostic.location ? `:${diagnostic.location.line}:${diagnostic.location.column}` : "";
      return `${diagnostic.path}${location}: ${diagnostic.message}`;
    }).join("\n"));
    this.name = "AgentDefinitionParseError";
  }
}

function parseVisibleAgentDefinition(path: string, content: string, origin?: DefinitionOrigin): AgentDefinition {
  const parsed = parseSharedAgentDefinition(
    { path, content, origin },
    { fallbackName: path.split("/").pop()?.replace(/\.md$/, ""), requiredFields: [] },
  );
  if (!parsed.ok) throw new AgentDefinitionParseError(parsed.diagnostics);

  const { definition } = parsed;
  const metadata = definition.metadata;
  return {
    definition,
    name: definition.name,
    description: definition.description,
    model: definition.model,
    tools: definition.tools?.join(","),
    skills: definition.skills?.join(","),
    thinking: definition.thinking,
    denyTools: metadataString(metadata, "deny-tools"),
    spawning: metadataBoolean(metadata, "spawning"),
    autoExit: metadataBoolean(metadata, "auto-exit"),
    interactive: metadataBoolean(metadata, "interactive"),
    sessionMode: parseSessionMode(metadataString(metadata, "session-mode")),
    cwd: definition.cwd,
    disableModelInvocation: metadataBoolean(metadata, "disable-model-invocation") ?? false,
  };
}

function agentDefinitionDirs(cwd = process.cwd()): Array<{ path: string; source: AgentSource }> {
  return [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(cwd, ".pi", "agents"), source: "project" },
  ];
}

function discoverAgentDefinitions(dirs = agentDefinitionDirs(), requestedName?: string): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition[]>();
  const errors = new Map<string, Error>();
  // Keep the entire inventory until authority/shadow validation has completed.
  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    const canonicalRoot = realpathSync(dir);
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const definitionPath = join(dir, file);
      const names = [file.replace(/\.md$/, "")];
      try {
        const canonicalPath = realpathSync(definitionPath);
        const content = readFileSync(canonicalPath, "utf8");
        const declared = parseFrontmatter<Record<string, unknown>>(content).frontmatter.name;
        if (typeof declared === "string" && declared.trim()) names.push(declared.trim());
        const inside = relative(canonicalRoot, canonicalPath);
        const escaped = inside === ".." || inside.startsWith("../") || isAbsolute(inside);
        let parsed: AgentDefinition;
        try {
          parsed = parseVisibleAgentDefinition(definitionPath, content, escaped ? undefined : {
            kind: source === "package" ? "installed-package" : source === "global" ? "global-user" : "project",
            canonicalPath, canonicalRoot,
          });
        } catch (error) {
          if (escaped) throw new Error(`Agent definition escapes canonical discovery root: ${definitionPath}: ${error}`);
          throw error;
        }
        const candidates = agents.get(parsed.name) ?? [];
        candidates.push({ ...parsed, source });
        agents.set(parsed.name, candidates);
      } catch (error) {
        for (const name of names) errors.set(name, error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
  if (requestedName && errors.has(requestedName)) throw errors.get(requestedName)!;
  const selected: ListedAgentDefinition[] = [];
  for (const [name, candidates] of agents) {
    if (requestedName && name !== requestedName) continue;
    if (errors.has(name)) continue;
    try {
      const definition = selectAgentDefinition(candidates.map(candidate => candidate.definition));
      selected.push(candidates.find(candidate => candidate.definition === definition)!);
    } catch (error) { if (requestedName) throw error; }
  }
  return selected;
}

function normalizeOptionalString(value?: string): string | undefined {
  return value?.trim() || undefined;
}

function resolveVisibleLaunchIntent(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
  callerCwd: string,
): AgentLaunchIntent {
  const definition = agentDefs?.definition ?? { name: params.agent ?? params.name, metadata: {} };
  const list = (value: string | undefined): readonly string[] | undefined =>
    normalizeOptionalString(value)?.split(",").map((entry) => entry.trim()).filter(Boolean);
  return resolveAgentLaunchIntent(definition, params.task, callerCwd, {
    model: normalizeOptionalString(params.model),
    tools: list(params.tools),
    skills: list(params.skills),
    cwd: normalizeOptionalString(params.cwd),
    ...(!definition.systemPrompt?.text.trim() && normalizeOptionalString(params.systemPrompt)
      ? { systemPrompt: { text: normalizeOptionalString(params.systemPrompt)! } }
      : {}),
  });
}

function resolveVisibleIdentityRouting(intent: AgentLaunchIntent): {
  identity: string | null;
  roleBlock: string;
  cliFlag: "--system-prompt" | "--append-system-prompt" | null;
} {
  const prompt = intent.effective.systemPrompt;
  const identity = prompt?.text || null;
  const cliFlag = prompt?.mode === "replace"
    ? "--system-prompt"
    : prompt?.mode === "append"
      ? "--append-system-prompt"
      : null;
  return {
    identity,
    roleBlock: identity && !cliFlag ? `\n\n${identity}` : "",
    cliFlag,
  };
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
  callerCwd = process.cwd(),
): { effectiveCwd: string | null; effectiveAgentDir: string } {
  const explicitCwd = normalizeOptionalString(params.cwd);
  const hasConfiguredCwd = explicitCwd != null || agentDefs?.definition.cwd != null;
  const rawCwd = hasConfiguredCwd ? resolveVisibleLaunchIntent(params, agentDefs, callerCwd).cwd : null;
  const cwdIsFromAgent = explicitCwd == null && rawCwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : callerCwd;
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir &&
    effectiveCwd &&
    existsSync(localAgentDir) &&
    realpathSync(resolve(effectiveCwd)) !== realpathSync(resolve(callerCwd))
      ? localAgentDir
      : getAgentConfigDir();
  return { effectiveCwd, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  if (params.fork) return "fork";
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` tool parameter wins.
 *   2. Explicit `interactive` frontmatter field on the agent.
 *   3. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, worker, reviewer) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (planner, iterate/fork) and
 *      stall pings are noise.
 *
 * When no agent defs exist at all (bare `subagent({ name, task })` call,
 * typical for `/iterate` with `fork: true`), `autoExit` is undefined and the
 * subagent is treated as interactive — matching the intent of iterate.
 */
function resolveEffectiveInteractive(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (params.interactive != null) return params.interactive;
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

function loadAgentDefaults(agentName: string, callerCwd?: string): AgentDefaults | null {
  return discoverAgentDefinitions(agentDefinitionDirs(callerCwd), agentName)[0] ?? null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready
 * (for example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function countNonemptyLines(file: string): number {
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).length;
}

function rexUnavailableResult() {
  return {
    content: [{ type: "text" as const, text: "Start Pi inside a local Rex terminal to launch or resume this subagent." }],
    details: { error: "local Rex block required" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }
  if (snapshot.kind === "finishing") return ` finishing ${snapshot.elapsedText} `;

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

const rexNativeCapabilities = { ...claudeJobCapabilities, termination: "rex-block-close", resume: "unsupported" } as const;
const rexDelegatedCapabilities = { ...rexNativeCapabilities, timeout: "process-deadline" } as const;
type PreparedNativeJob = (ReturnType<typeof prepareNativeJob> & { delegated?: false }) | ReturnType<typeof prepareDelegatedJob>;

type PresentableResult = Pick<
  SubagentResult,
  | "exitCode"
  | "elapsed"
  | "summary"
  | "sessionFile"
  | "sessionFileExists"
  | "error"
  | "errorMessage"
  | "runner"
  | "projection"
  | "outputFile"
  | "outputCapture"
  | "nativeDiagnostics"
>;

function describeResultPresentation(result: PresentableResult, name: string) {
  if (result.error === "terminated" || result.error === "cancelled") {
    const status = result.error === "terminated" ? "terminated" : "cancelled";
    const cause = status === "terminated" ? "terminated by parent request" : "cancelled by parent session";
    return { failed: true, status, headline: `Sub-agent "${name}" was ${cause}.` };
  }
  if (result.errorMessage) {
    return {
      failed: true,
      status: "failed (provider/agent error)",
      headline: `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} (provider/agent error).`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      failed: true,
      status: `failed (exit ${result.exitCode})`,
      headline: `Sub-agent "${name}" failed (exit code ${result.exitCode}).`,
    };
  }
  return {
    failed: false,
    status: "completed",
    headline: `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).`,
  };
}

function resolveResultPresentation(result: PresentableResult, name: string): string {
  if (result.runner) {
    const disposition = result.projection?.terminal ? result.projection.disposition : `${result.projection?.disposition ?? "pending"} (closure unconfirmed; owner retained)`;
    return `${result.runner} job "${name}": ${disposition}. ` +
      `Task outcome is unknown; process completion is invocation evidence only.\n` +
      `Capture: current-job-stdout; ${result.outputCapture?.complete ? "complete private file" : "unconfirmed"}; ` +
      `model view ${result.outputCapture ? result.outputCapture.truncated ? "truncated to 64 KiB" : "not truncated" : "unavailable"}.\n` +
      `Private stdout: ${result.outputFile ?? "unavailable"}\n` +
      `Private stderr: ${result.outputCapture?.diagnosticPath ?? "unconfirmed"}; diagnostic view ${result.outputCapture?.diagnosticTruncated ? "truncated to 8 KiB" : "not truncated or unavailable"}.\n` +
      `Diagnostics: ${result.nativeDiagnostics ?? result.errorMessage ?? "none"}\n\n${result.summary}`;
  }
  const sessionRef = result.sessionFile
    ? result.sessionFileExists === false
      ? `\n\nPlanned session (not created): ${result.sessionFile}`
      : `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`
    : "";

  const presentation = describeResultPresentation(result, name);
  if (result.error === "terminated" || result.error === "cancelled") {
    const diagnostic = result.errorMessage ? `\n\nDiagnostic: ${result.errorMessage}` : "";
    return `${presentation.headline}\n\n${result.summary}${diagnostic}${sessionRef}`;
  }

  if (result.errorMessage) {
    return (
      `${presentation.headline}\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_resume.${sessionRef}`
    );
  }

  return `${presentation.headline}\n\n${result.summary}${sessionRef}`;
}

function projectResultDetails(
  result: SubagentResult,
  context: { name: string; task: string; agent?: string; sessionFile?: string },
) {
  return {
    name: context.name,
    task: context.task,
    ...(context.agent ? { agent: context.agent } : {}),
    exitCode: result.exitCode,
    elapsed: result.elapsed,
    sessionFile: context.sessionFile ?? result.sessionFile,
    sessionFileExists: result.sessionFileExists,
    ...(result.error ? { error: result.error } : {}),
    ...(result.failureContext ?? {}),
    ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    ...(result.runner ? {
      runner: result.runner, capabilities: result.nativeReference?.selector.kind === 'one-shot' ? rexDelegatedCapabilities : rexNativeCapabilities,
      nativeReference: result.nativeReference,
      hostEvidence: result.hostEvidence, projection: result.projection, completion: result.completion,
      outputFile: result.outputFile, outputCapture: result.outputCapture, nativeDiagnostics: result.nativeDiagnostics,
    } : {}),
  };
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  runner?: "claude" | "agy";
  nativeDiagnostics?: string;
  nativeReference?: PreparedNativeJob["nativeReference"];
  hostEvidence?: RexHostRef & { nativeEntry?: NativeEntryProof };
  outputCapture?: ReturnType<typeof readNativeCapture>["capture"];
  projection?: ReturnType<typeof projectAgentRunStatus>;
  completion?: AgentRunCompletion;
  outputFile?: string;
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  sessionFileExists?: boolean;
  exitCode: number;
  elapsed: number;
  error?: string;
  failureContext?: {
    surface: string;
    launchScriptFile?: string;
    activityFile?: string;
    watcherAborted: boolean;
    watcherAbortReason?: string;
    moduleAborted: boolean;
    moduleAbortReason?: string;
  };
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  ping?: { name: string; message: string };
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  runId: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  rexHost: RexHostRef;
  rexProcess: RexProcessProof;
  rexObserved?: { at: number; state: RexBlockObservation | undefined };
  rexClose?: Promise<void>;
  rexCleanupError?: string;
  nativeJob?: PreparedNativeJob;
  nativeState?: AgentRunState;
  nativeSequence?: number;
  nativeCapturePaths?: NativeCapturePaths;
  nativeCapture?: ReturnType<typeof readNativeCapture>;
  nativeObservation?: Promise<void>;
  nativeControlPromise?: Promise<void>;
  nativeStopDeadline?: number;
  nativeStopTimeoutMs?: number;
  rexNativeExitFile?: string;
  rexNativeRemoved?: boolean;
  nativeObserverDetached?: boolean;
  nativeEntryProof?: NativeEntryProof;
  nativeProcessProbe?: (pid: number, signal: 0) => void;
  nativePartialCapture?: ReturnType<typeof readNativePartialCapture>;
  nativeDiagnostic?: string;
  nativeCaptureRead?: typeof readNativeCapture;
  nativePollInterval?: number;
  startTime: number;
  sessionFile: string;
  /** Exact Pi transcript identity; unlike a host pane reference, this is resumable. */
  piSessionRef?: string;
  transcriptStartLine: number;
  completionState?: VisibleCompletionState;
  childSnapshotFile?: string;
  wrapperExitFile?: string;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  statusState: SubagentStatusState;
  interruptCount?: number;
  interruptRequestedAt?: number;
  sessionMtimeMs?: number;
  sessionProgressAt?: number;
  terminationRequestedAt?: number;
  terminationRequestState?: "pending" | "accepted";
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /** Whether this child can directly launch another visible subagent. */
  canSpawnDirectChildren: boolean;
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();
const unconfirmedRexLaunches = new Map<string, string>();
let pendingOwnedLaunches = 0;

function notifyOwnershipChanged(): void {
  notifyDirectChildCount(getDirectChildCount());
}

function beginOwnedLaunch(): () => void {
  pendingOwnedLaunches += 1;
  notifyOwnershipChanged();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    pendingOwnedLaunches = Math.max(0, pendingOwnedLaunches - 1);
    notifyOwnershipChanged();
  };
}

function registerRunningSubagent(running: RunningSubagent): void {
  runningSubagents.set(running.id, running);
  notifyOwnershipChanged();
}

function releaseRunningSubagent(id: string): boolean {
  if (!runningSubagents.delete(id)) return false;
  notifyOwnershipChanged();
  return true;
}

async function launchOwnedRexRun(
  connection: RexConnection,
  spec: { runId: string; name: string; interactive: boolean; cwd: string; script: string; command: string },
): Promise<RexHostRef> {
  const { script, runId } = spec;
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  const environment = [`export REX_SERVER=${shellEscape(connection.endpoint)}`];
  if (isAbsolute(connection.executable)) environment.push(`export PI_SUBAGENT_REX_BIN=${shellEscape(connection.executable)}`);
  if (process.env.PATH) environment.push(`export PATH=${shellEscape(process.env.PATH)}`);
  writeFileSync(script, [...environment, spec.command, ""].join("\n"), { mode: 0o600, flag: "wx" });
  try { return await launchRexChild(connection, { ...spec, label: rexTaskLabel(spec.name, runId) }); }
  catch (error) {
    if (error instanceof RexLaunchUnconfirmed) {
      unconfirmedRexLaunches.set(runId, `${error.message}; script: ${script}`);
      notifyOwnershipChanged();
    }
    throw error;
  }
}

function rexCleanupDiagnostic(running: RunningSubagent, error: unknown): string {
  if (running.nativeJob && running.nativeCapturePaths) {
    running.nativeEntryProof = probeNativeEntry(running.nativeCapturePaths, running.runId, running.nativeProcessProbe);
  }
  const message = error instanceof Error ? error.message : String(error);
  return `${running.name} [${running.id}], Rex block ${running.rexHost.block}: ${message}`;
}

async function closeOwnedSubagent(running: RunningSubagent): Promise<void> {
  if (running.nativeJob) {
    const deadline = nativeStopDeadline(running);
    if (running.nativeState!.process.status !== "exited") {
      await withinNativeStopBudget(requestNativeStop(running, "terminate"), deadline);
      await withinNativeStopBudget(ensureNativeObservation(running), deadline);
      await assertRexProcessExited(running);
    }
    await withinNativeStopBudget(removeRexNativeBlock(running), deadline);
    return;
  }
  // A close failure can occur after submission; retain the outcome instead of replaying it.
  running.rexClose ??= closeRexChild(running.rexHost).then(() => { running.rexCleanupError = undefined; }, error => {
    running.rexCleanupError = error instanceof Error ? error.message : String(error);
    throw error;
  });
  return running.rexClose;
}

async function assertRexProcessExited(running: RunningSubagent): Promise<void> {
  if (running.nativeJob) {
    if (running.nativeState!.process.status !== "exited") throw new Error("Original Rex wrapper and native entry exit remain unconfirmed; raw capture retained");
    return;
  }
  const state = running.completionState!;
  const evidence = { state, childSnapshotFile: running.childSnapshotFile!, wrapperExitFile: running.wrapperExitFile! };
  for (const grace of [0, 50, 150, 300]) {
    if (grace) await new Promise(resolve => setTimeout(resolve, grace));
    observeVisibleCompletion(evidence);
    if (state.core.process.status === "exited" || confirmRexProcessesGone(evidence, running.rexProcess)) {
      running.rexCleanupError = undefined;
      return;
    }
  }
  running.rexCleanupError = `Rex block ${running.surface} closed; original wrapper or Pi exit remains unconfirmed`;
  throw new Error(running.rexCleanupError);
}

async function shutdownOwnedSubagents(reason: string): Promise<string[]> {
  const owned = [...runningSubagents.values()];
  for (const running of owned) {
    if (running.nativeJob) { running.nativeObserverDetached = true; nativeStopDeadline(running); }
    running.abortController?.abort(`session_shutdown:${reason}`);
  }
  const failures: string[] = [...unconfirmedRexLaunches.values()];
  await Promise.all(owned.map(async running => {
    try {
      await closeOwnedSubagent(running);
      await assertRexProcessExited(running);
      releaseRunningSubagent(running.id);
    } catch (error) {
      failures.push(rexCleanupDiagnostic(running, error));
    }
    if (running.nativeJob && running.nativeObservation) {
      try { await withinNativeStopBudget(running.nativeObservation, running.nativeStopDeadline!); }
      catch (error) { failures.push(rexCleanupDiagnostic(running, error)); }
    }
  }));
  return failures;
}

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;

/**
 * Whether the session this module captured is still usable.
 *
 * Subagent completions, watchers, and status intervals all resolve on their own
 * timeline and routinely land after the session has been replaced, reloaded, or
 * torn down. Both the `pi` API and a captured ctx throw once the runtime is
 * invalidated, so anything resuming after an await or timer has to check rather
 * than assume. Set on `session_start`, cleared on `session_shutdown`.
 */
let sessionActive = false;

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

function renderSubagentWidgetLines(agents: RunningSubagent[], width: number): string[] {
  const count = agents.length;
  const title = "Subagents";
  const info = `${count} running`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of agents) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    const left = ` ${elapsed}  ${agent.name}${agentTag} `;
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const rexBlocked = agent.rexObserved && Date.now() - agent.rexObserved.at < 10000
      && snapshot.kind !== "finishing" && !agent.terminationRequestState ? agent.rexObserved.state?.blocked : undefined;
    const right = statusConfig.enabled
      ? rexBlocked ? ` blocked${rexBlocked === "unknown" ? "" : ` · ${rexBlocked}`} ` : formatWidgetRightLabel(snapshot)
      : agent.nativeJob?.nativeReference.runner === "claude" ? " running… " : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  lines.push(borderBottom(width));
  return lines;
}

/**
 * The current session ctx when it is live and able to render UI, otherwise null.
 *
 * `hasUI` is a getter that throws once the runtime has been invalidated, so
 * holding a non-null reference is not a safety check on its own — it has to be
 * probed. Clears the stale reference on the way out so later calls
 * short-circuit instead of re-probing a dead ctx.
 */
function activeUICtx(): ExtensionContext | null {
  if (!sessionActive) return null;
  const ctx = latestCtx;
  if (!ctx) return null;
  try {
    return ctx.hasUI ? ctx : null;
  } catch {
    sessionActive = false;
    latestCtx = null;
    return null;
  }
}

/**
 * Deliver a message from deferred work, tolerating a torn-down session.
 *
 * Returns whether the message was actually delivered. Callers in timers and
 * promise continuations should prefer this over `pi.sendMessage`, which throws
 * rather than no-ops once the runtime is stale — an uncaught throw there kills
 * the process in headless modes, where nothing is watching to recover.
 */
function sendIfActive(
  pi: ExtensionAPI,
  message: Parameters<ExtensionAPI["sendMessage"]>[0],
  options?: Parameters<ExtensionAPI["sendMessage"]>[1],
): boolean {
  if (!sessionActive) return false;
  try {
    pi.sendMessage(message, options);
    return true;
  } catch {
    sessionActive = false;
    return false;
  }
}

function updateWidget() {
  const ctx = activeUICtx();
  if (!ctx) return;

  if (runningSubagents.size === 0) {
    ctx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  ctx.ui.setWidget(
    "subagent-status",
    (_tui: any, _theme: any) => {
      return {
        invalidate() {},
        render(width: number) {
          return renderSubagentWidgetLines(Array.from(runningSubagents.values()), width);
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

const SUBAGENT_CONTROL_TOOLS = ["caller_ping", "subagent_done"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call subagent_done.
 */
function buildSubagentToolAllowlist(effectiveTools?: string): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  if (requested.length === 0) return null;

  const allow = new Set(requested);
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

function buildPiModelArgs(effectiveModel?: string, effectiveThinking?: string): string[] {
  if (!effectiveModel) return [];
  const model = effectiveThinking ? `${effectiveModel}:${effectiveThinking}` : effectiveModel;
  return ["--model", shellEscape(model)];
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.nativeJob) return;

  if (running.completionState && running.childSnapshotFile && running.wrapperExitFile) {
    const completionStatus = observeVisibleCompletion({ state: running.completionState, childSnapshotFile: running.childSnapshotFile, wrapperExitFile: running.wrapperExitFile });
    if (completionStatus.status === "finishing") {
      running.statusState = forceStatusFinishing(running.statusState, observedAt);
      return;
    }
  }

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  // If extension-owned activity telemetry is unavailable, use child-session
  // writes as a weaker progress signal. This prevents a child that is visibly
  // producing transcript entries from being called stalled solely because its
  // activity snapshot is missing or temporarily unreadable.
  try {
    const sessionMtimeMs = statSync(running.sessionFile).mtimeMs;
    if (running.sessionMtimeMs == null || sessionMtimeMs > running.sessionMtimeMs) {
      running.sessionMtimeMs = sessionMtimeMs;
      running.sessionProgressAt = observedAt;
      running.statusState = observeStatus(running.statusState, {
        snapshot: "present",
        updatedAt: observedAt,
        sequence: running.statusState.lastActivitySequence == null
          ? 0
          : running.statusState.lastActivitySequence + 1,
        phase: "active",
        active: true,
        activeScope: "streaming",
        activeSince: observedAt,
        latestEvent: "session_progress",
        activityLabel: "session transcript",
      }, observedAt);
      return;
    }
  } catch {}

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

function resolveInterruptTarget(params: { id?: string; name?: string }):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedId = params.id?.trim();
  if (requestedId) {
    const running = runningSubagents.get(requestedId);
    return running ? { running } : { error: `No running subagent with id "${requestedId}".` };
  }

  const requestedName = params.name?.trim();
  if (!requestedName) {
    return { error: "Provide a running subagent id or exact display name." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    return { error: `No running subagent named "${requestedName}".` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

type InterruptResult = { content: { type: "text"; text: string }[]; details: Record<string, unknown> };

async function handleSubagentInterrupt(params: { id?: string; name?: string }): Promise<InterruptResult> {
  const resolved = resolveInterruptTarget(params);
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  if (running.nativeJob) {
    return {
      content: [{
        type: "text" as const,
        text:
          "Turn-only Escape interrupt is currently supported only for Pi-backed subagents. Use subagent_terminate for a correlated hard stop of a native job.",
      }],
      details: { error: `${running.nativeJob.nativeReference.runner} interrupt unsupported`, id: running.id, name: running.name },
    };
  }

  try { await sendRexEscape(running.rexHost); }
  catch (error) {
    const message = `Rex Escape failed: ${error instanceof Error ? error.message : String(error)}`;
    return { content: [{ type: "text", text: message }], details: { error: message, id: running.id, name: running.name } };
  }
  const now = Date.now();
  observeRunningSubagent(running, now);

  running.interruptCount = (running.interruptCount ?? 0) + 1;
  running.interruptRequestedAt = now;
  if (running.completionState) recordVisibleControl(running.completionState, { kind: "interrupt-requested", mode: "turn-escape" });
  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{
      type: "text" as const,
      text:
        `Escape sent to the active turn of subagent "${running.name}". ` +
        `The process remains alive and registered; use subagent_terminate for a hard stop.\n\n` +
        `ID: ${running.id}\nSurface: ${running.surface}\nSession: ${running.sessionFile}`,
    }],
    details: {
      id: running.id,
      name: running.name,
      status: "interrupt_requested",
      interruptCount: running.interruptCount,
      surface: running.surface,
      sessionFile: running.sessionFile,
    },
  };
}

async function handleSubagentTerminate(params: { id?: string; name?: string }) {
  const resolved = resolveInterruptTarget(params);
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  if (running.nativeJob) {
    try {
      const deadline = nativeStopDeadline(running);
      await withinNativeStopBudget(requestNativeStop(running, "terminate"), deadline);
      await withinNativeStopBudget(closeOwnedSubagent(running), deadline);
      const confirmed = running.nativeState?.process.status === "exited";
      if (confirmed) releaseRunningSubagent(running.id);
      const capture = running.nativeCapture ?? running.nativePartialCapture;
      const captureText = capture?.capture.complete ? "Current-job capture is complete." : `Capture is incomplete/partial; raw stdout retained at ${running.nativeCapturePaths?.stdout}.`;
      return { content: [{ type: "text" as const, text: confirmed
        ? `Native entry/pipeline and Rex wrapper closure confirmed for "${running.name}". Unrecorded descendants are not certified. ${captureText}`
        : "Native termination remains unconfirmed." }],
        details: { id: running.id, status: confirmed ? running.nativeState!.control.status === "none" ? "exited" : "terminated" : "termination_requested_unconfirmed", runner: running.nativeJob!.nativeReference.runner,
          hostEvidence: nativeHostEvidence(running), outputFile: running.nativeCapturePaths?.stdout, outputCapture: capture?.capture } };
    } catch (error) {
      running.nativeDiagnostic = rexCleanupDiagnostic(running, error);
      return { content: [{ type: "text" as const, text: `Native termination/cleanup unconfirmed: ${running.nativeDiagnostic}` }],
        details: { id: running.id, error: "termination-unconfirmed", hostEvidence: nativeHostEvidence(running),
          outputFile: running.nativeCapturePaths?.stdout, outputCapture: (running.nativeCapture ?? running.nativePartialCapture)?.capture } };
    }
  }
  observeRunningSubagent(running);
  const directChildCount = running.activityRead?.ok ? running.activity?.directChildCount : undefined;
  if (running.canSpawnDirectChildren && directChildCount !== 0) {
    const count = directChildCount;
    const ownership = count == null ? "its direct-child ownership is not yet known" : `it owns ${count} running direct child${count === 1 ? "" : "ren"}`;
    const message =
      `Cannot hard-terminate subagent "${running.name}" because ${ownership}. ` +
      "Wait for its children to finish or terminate them from their direct owner first.";
    return {
      content: [{ type: "text" as const, text: message }],
      details: {
        error: "owned-subagents-active",
        id: running.id,
        name: running.name,
        directChildCount: count,
        surface: running.surface,
        sessionFile: running.sessionFile,
      },
    };
  }
  if (running.completionState && running.childSnapshotFile && running.wrapperExitFile) {
    observeVisibleCompletion({ state: running.completionState, childSnapshotFile: running.childSnapshotFile, wrapperExitFile: running.wrapperExitFile });
  }
  if (running.terminationRequestState) {
    return {
      content: [{ type: "text" as const, text: `Termination was already requested for subagent "${running.name}"; process exit remains unconfirmed.` }],
      details: { id: running.id, name: running.name, status: "termination_requested_unconfirmed", surface: running.surface, sessionFile: running.sessionFile },
    };
  }

  running.terminationRequestState = "pending";
  running.terminationRequestedAt = Date.now();
  if (running.completionState) {
    recordVisibleControl(running.completionState, { kind: "terminate-requested", mode: "process-signal" });
  }
  try {
    await closeOwnedSubagent(running);
  } catch (error: any) {
    running.terminationRequestState = undefined;
    const message =
      `Failed to terminate subagent "${running.name}": ${error?.message ?? String(error)}`;
    return {
      content: [{ type: "text" as const, text: message }],
      details: {
        error: message,
        id: running.id,
        name: running.name,
        surface: running.surface,
        sessionFile: running.sessionFile,
      },
    };
  }

  running.terminationRequestState = "accepted";
  updateWidget();

  const confirmed = running.completionState?.core.process.status === "exited" ?? false;
  return {
    content: [{
      type: "text" as const,
      text: confirmed
        ? `Termination confirmed for subagent "${running.name}".\n\nID: ${running.id}\nSession: ${running.sessionFile}`
        : `Termination requested for subagent "${running.name}"; process exit is unconfirmed and the run remains registered.\n\nID: ${running.id}\nSession: ${running.sessionFile}`,
    }],
    details: {
      id: running.id,
      name: running.name,
      status: confirmed ? "terminated" : "termination_requested_unconfirmed",
      surface: running.surface,
      sessionFile: running.sessionFile,
    },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const transitionDetails: Array<Record<string, unknown>> = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
        transitionDetails.push({
          id: running.id,
          name: running.name,
          status: snapshot.kind,
          surface: running.surface,
          sessionFile: running.sessionFile,
          activityFile: running.activityFile,
          snapshotState: snapshot.snapshotState,
          snapshotError: snapshot.snapshotError,
          phase: running.activity?.phase,
          currentTool: running.activity?.toolActive ? running.activity.toolName : undefined,
          lastProgressAt: running.activity?.updatedAt ?? running.sessionProgressAt,
          latestEvent: running.activity?.latestEvent,
          interruptCount: running.interruptCount ?? 0,
          interruptRequestedAt: running.interruptRequestedAt,
        });
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      sendIfActive(pi,
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: {
            lines: capped.visibleLines,
            overflow: capped.overflow,
            subagents: transitionDetails,
          },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

function completionExitCode(completion: AgentRunCompletion): number {
  if (completion.execution === "normal-exit") return 0;
  return completion.processExit?.kind === "shell" && completion.processExit.shellStatus !== 0
    ? completion.processExit.shellStatus
    : 1;
}

function resolveResumeLaunchBehavior(params: { autoExit?: boolean }): { autoExit: boolean; interactive: boolean } {
  const autoExit = params.autoExit ?? true;
  return { autoExit, interactive: !autoExit };
}

function canSpawnDirectChildren(activeTools: readonly string[] | null, deniedTools: ReadonlySet<string>): boolean {
  return !deniedTools.has("subagent") && (activeTools === null || activeTools.includes("subagent"));
}

function createLaunchPolicySeed(params: {
  agent?: string;
  deniedTools: ReadonlySet<string>;
  cwd: string;
  agentDir: string;
  systemPrompt: AgentLaunchIntent["effective"]["systemPrompt"];
  requestedSkills: readonly string[];
}): LaunchPolicySeed {
  return {
    version: 2,
    agent: params.agent ?? null,
    deniedTools: [...params.deniedTools].sort(),
    cwd: params.cwd,
    agentDir: params.agentDir,
    systemPrompt: params.systemPrompt
      ? { mode: params.systemPrompt.mode ?? null, text: params.systemPrompt.text }
      : null,
    requestedSkills: [...params.requestedSkills],
  };
}

function resumePolicyCanSpawn(policy: ResumePolicy): boolean {
  return canSpawnDirectChildren(policy.activeTools, new Set(policy.deniedTools));
}

export const __test__ = {
  borderLine,
  renderSubagentWidgetLines,
  prepareNativeJob,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  resolveVisibleLaunchIntent,
  resolveSubagentPaths,
  resolveVisibleIdentityRouting,
  parseVisibleAgentDefinition,
  buildSubagentToolAllowlist,
  buildPiModelArgs,
  SubagentParams,
  launchSubagent,
  formatWidgetRightLabel,
  observeRunningSubagent,
  resolveDenyTools,
  resolveInterruptTarget,
  handleSubagentInterrupt,
  handleSubagentTerminate,
  resolveResultPresentation,
  projectResultDetails,
  completionExitCode,
  resolveResumeLaunchBehavior,
  canSpawnDirectChildren,
  beginOwnedLaunch,
  createLaunchPolicySeed,
  resumePolicyCanSpawn,
  registerRunningSubagent,
  releaseRunningSubagent,
  shutdownOwnedSubagents,
  watchSubagent,
  runningSubagents,
  formatElapsed,
  getModuleAbortSignal,
  abortModulePolls,
  ensureModuleAbortController,
};

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

/**
 * Start one owned Rex block and return its receipt without observing completion.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
  params: typeof SubagentParams.static,
  ctx: { sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string }; cwd: string },
  options?: { skillCatalog?: ReturnType<ExtensionAPI["getCommands"]> },
): Promise<RunningSubagent> {
  if (!Value.Check(SubagentParams, params)) {
    throw new Error(`Invalid subagent parameters: ${[...Value.Errors(SubagentParams, params)].map(error => `${error.path}: ${error.message}`).join("; ")}`);
  }
  if (params.acpProfile !== undefined) throw new Error("ACP profiles require the explicit ACP dispatch route.");
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? loadAgentDefaults(params.agent, ctx.cwd) : null;
  if (params.agent && !agentDefs) throw new Error(`Unknown agent: ${params.agent}`);
  const runner = agentDefs?.definition.runner ?? "pi";
  if (runner !== "pi") {
    const definition = agentDefs!.definition;
    const delegated = definition.delegated !== undefined;
    if (runner !== "claude" && runner !== "agy") throw new Error(`Runner "${runner}" is not supported by Rex subagents.`);
    if (!delegated && !canUseRestrictedClaudeOnRex(definition)) {
      throw new Error("Rex native jobs require a one-shot read-only Claude profile (Read/Glob/Grep, dontAsk, no MCP) or a supported Claude/AGY harness-permission profile.");
    }
    const rex = await resolveRexConnection();
    const skills = delegated ? [] : await resolveNativeSkills(definition.skills ?? [], options?.skillCatalog ?? [], ctx.cwd, getAgentConfigDir());
    const jobContext = { parentCwd: ctx.cwd, managedSessionId: randomUUID(), nativeName: randomUUID(), env: { ...process.env }, skills };
    const nativeJob: PreparedNativeJob = delegated
      ? prepareDelegatedJob(definition, params, jobContext)
      : prepareNativeJob(definition, params, jobContext);
    if (!ctx.sessionManager.getSessionFile()) throw new Error("No session file");
    const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
    const launchScriptFile = join(artifactDir, "subagent-scripts", `${id}.${runner}.sh`);
    const wrapperStartFile = join(artifactDir, "subagent-completion", `${id}.native-start.json`);
    const nativeCapturePaths = {
      stdout: join(artifactDir, "subagent-completion", `${id}.native-stdout.txt`),
      stderr: join(artifactDir, "subagent-completion", `${id}.native-stderr.txt`),
      status: join(artifactDir, "subagent-completion", `${id}.native-capture.json`),
    };
    mkdirSync(dirname(nativeCapturePaths.stdout), { recursive: true, mode: 0o700 });
    const rexNativeExitFile = `${nativeCapturePaths.status}.wrapper-exit.json`;
    const captureCommand = buildNativeCaptureCommand(nativeJob.argv, nativeCapturePaths, id);
    const command = buildVisibleWrapperCommand({ piCommand: `(\n${captureCommand}\n)`, runId: id, wrapperStartFile,
      wrapperExitFile: rexNativeExitFile, nodeExecutable: requireRexNode() });
    const rexHost = await launchOwnedRexRun(rex, { runId: id, name: params.name, interactive: false,
      cwd: nativeJob.cwd, script: launchScriptFile, command });
    return {
      id, runId: id, name: params.name, task: params.task, agent: params.agent, sessionFile: "", startTime,
      canSpawnDirectChildren: false, nativeJob, nativeCapturePaths, nativeState: createAgentRunState(id, "native-job"),
      rexHost, surface: rexHost.block, launchScriptFile, rexNativeExitFile,
      rexProcess: { block: rexHost.block, wrapperStartFile }, transcriptStartLine: 0, interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
    };
  }

  const launchIntent = resolveVisibleLaunchIntent(params, agentDefs, ctx.cwd);
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);
  const rexLaunch = await resolveRexConnection();
  const effectiveModel = launchIntent.effective.model;
  const effectiveTools = launchIntent.effective.tools?.join(",");
  const effectiveThinking = launchIntent.effective.thinking;

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs, ctx.cwd);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }
  const transcriptStartLine = countNonemptyLines(subagentSessionFile);

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously."
    : "Complete your task. When finished, call the subagent_done tool. The user can interact with you at any time.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before calling subagent_done or before the user exits) should summarize what you accomplished.";
  const denySet = resolveDenyTools(agentDefs);
  const launchPolicySeed = createLaunchPolicySeed({
    agent: params.agent,
    deniedTools: denySet,
    cwd: targetCwdForSession,
    agentDir: effectiveAgentDir,
    systemPrompt: launchIntent.effective.systemPrompt,
    requestedSkills: launchIntent.effective.skills ?? [],
  });
  const { identity, roleBlock, cliFlag } = resolveVisibleIdentityRouting(launchIntent);
  const fullTask = inheritsConversationContext
    ? params.task
    : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;
  // ── Pi CLI path ──

  // Build pi command
  const parts = ["pi"];
  parts.push("--session", shellEscape(subagentSessionFile));

  const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));

  parts.push(...buildPiModelArgs(effectiveModel, effectiveThinking));

  // Pass agent body as system prompt via file to avoid shell escaping issues
  // with multiline content. Pi's --append-system-prompt and --system-prompt
  // auto-detect file paths and read their contents.
  if (cliFlag && identity) {
    const flag = cliFlag;
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = params.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const syspromptPath = join(artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(syspromptPath), { recursive: true });
    writeFileSync(syspromptPath, identity, "utf8");
    parts.push(flag, shellEscape(syspromptPath));
  }

  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools);
  if (toolAllowlist) {
    parts.push("--tools", shellEscape(toolAllowlist));
  }

  // Assign every authority-bearing variable explicitly so a nested launch
  // cannot inherit the direct parent's identity, deny set, or lifetime mode.
  const envParts: string[] = [
    `PI_CODING_AGENT_DIR=${shellEscape(effectiveAgentDir)}`,
    `PI_DENY_TOOLS=${shellEscape([...denySet].join(","))}`,
    `PI_SUBAGENT_NAME=${shellEscape(params.name)}`,
    `PI_SUBAGENT_AGENT=${shellEscape(params.agent ?? "")}`,
    `${RESUME_POLICY_ENV}=${shellEscape(serializeLaunchPolicySeed(launchPolicySeed))}`,
    `${RESUME_POLICY_RESTORE_ENV}=0`,
    `PI_SUBAGENT_AUTO_EXIT=${agentDefs?.autoExit ? "1" : "0"}`,
  ];
  const completionPaths = buildVisibleCompletionPaths(artifactDir, id);
  envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
  envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
  envParts.push(`PI_SUBAGENT_COMPLETION_FILE=${shellEscape(completionPaths.childSnapshot)}`);
  envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
  envParts.push('PI_SUBAGENT_SURFACE="$REX_BLOCK"');
  const envPrefix = envParts.join(" ") + " ";

  // Pass exactly one task prompt; the child bootstraps skills from launch policy.
  // Only full-context fork mode gets a direct task argument because it already
  // inherits the parent conversation. Blank-session modes use artifact-backed
  // handoff so the wrapper instructions arrive as the initial user message.
  let taskArg: string;
  if (launchBehavior.taskDelivery === "direct") {
    taskArg = fullTask;
  } else {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeName = params.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "") // strip everything except alphanumeric, spaces, hyphens
      .replace(/\s+/g, "-") // spaces to hyphens
      .replace(/-+/g, "-") // collapse multiple hyphens
      .replace(/^-|-$/g, ""); // trim leading/trailing hyphens
    const artifactName = `context/${safeName || "subagent"}-${timestamp}.md`;
    const artifactPath = join(artifactDir, artifactName);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, fullTask, "utf8");
    taskArg = `@${artifactPath}`;
  }

  parts.push(shellEscape(taskArg));

  // Resolve cwd — param overrides agent default, supports absolute and relative paths.
  // This was already computed above so session placement, PI_CODING_AGENT_DIR, and cd agree.
  const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";

  const piCommand = cdPrefix + envPrefix + parts.join(" ");
  const wrapperStartFile = join(artifactDir, "subagent-completion", `${id}.wrapper-start.json`);
  const command = buildVisibleWrapperCommand({
    piCommand,
    runId: id,
    wrapperExitFile: completionPaths.wrapperExit,
    wrapperStartFile, nodeExecutable: requireRexNode(),
  });
  const launchScriptName = `${(params.name || "subagent")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
  const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
  const rexHost = await launchOwnedRexRun(rexLaunch, { runId: id, name: params.name,
    interactive: effectiveInteractive, cwd: targetCwdForSession, script: launchScriptFile, command });

  const running: RunningSubagent = {
    id,
    runId: id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    surface: rexHost.block,
    startTime,
    sessionFile: subagentSessionFile,
    piSessionRef: subagentSessionFile,
    rexHost,
    rexProcess: { block: rexHost.block, wrapperStartFile },
    transcriptStartLine,
    completionState: createVisibleCompletionState(id),
    childSnapshotFile: completionPaths.childSnapshot,
    wrapperExitFile: completionPaths.wrapperExit,
    launchScriptFile,
    activityFile,
    interactive: effectiveInteractive,
    canSpawnDirectChildren: canSpawnDirectChildren(
      toolAllowlist ? toolAllowlist.split(",") : null,
      denySet,
    ),
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  return running;
}

function recordNativeEvidence(running: RunningSubagent, data: Record<string, unknown> & { kind: AgentRunEvidence["kind"] }) {
  running.nativeState = reduceAgentRunEvidence(running.nativeState!, {
    ...data, runId: running.runId, sourceId: "rex-native-job", sequence: running.nativeSequence = (running.nativeSequence ?? 0) + 1,
    observedAt: new Date().toISOString(),
  } as AgentRunEvidence);
}

function nativeStopDeadline(running: RunningSubagent): number {
  if (!running.nativeStopDeadline || running.nativeStopDeadline <= Date.now()) {
    running.nativeStopDeadline = Date.now() + (running.nativeStopTimeoutMs ?? 10_000);
  }
  return running.nativeStopDeadline;
}

async function withinNativeStopBudget<T>(operation: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Native stop observation budget expired; closure is unconfirmed")), Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer!); }
}

function nativeHostEvidence(running: RunningSubagent): SubagentResult['hostEvidence'] {
  return { ...running.rexHost, nativeEntry: running.nativeEntryProof };
}

function removeRexNativeBlock(running: RunningSubagent): Promise<void> {
  if (running.rexNativeRemoved) return Promise.resolve();
  // Keep a rejected promise: submission may have reached Rex. Never retry an ambiguous close.
  running.rexClose ??= closeRexChild(running.rexHost).then(() => { running.rexNativeRemoved = true; });
  return running.rexClose;
}

async function observeRexNative(running: RunningSubagent): Promise<void> {
  const host = running.rexHost;
  recordNativeEvidence(running, { kind: "host-started", hostRef: host.block });
  for (;;) {
    try {
      const observed = observeRexNativeExit({ block: host.block, runId: running.runId, start: running.rexProcess.wrapperStartFile,
        exit: running.rexNativeExitFile!, capture: running.nativeCapturePaths! }, running.nativeProcessProbe, running.nativeCaptureRead);
      if (observed && !observed.output && !running.nativeStopDeadline && await isRexBlockAbsent(host)) {
        running.rexNativeRemoved = true;
      }
      if (observed?.output || (observed && running.rexNativeRemoved)) {
        running.nativeEntryProof = observed.entry;
        if (!running.rexNativeRemoved) await withinNativeStopBudget(removeRexNativeBlock(running), nativeStopDeadline(running));
        running.nativeCapture = observed.output;
        if (!observed.output) {
          try { running.nativePartialCapture = readNativePartialCapture(running.nativeCapturePaths!); } catch {}
        }
        recordNativeEvidence(running, { kind: "process-exited", exit: { kind: "native", code: observed.output?.nativeExit ?? null, signal: null } });
        if (running.nativeJob?.delegated) {
          if (observed.output) {
            const result = readDelegatedResult(running.nativeJob.nativeReference.runner, observed.output);
            running.nativeCapture = { ...observed.output, output: result.output, diagnostic: "" };
            if (result.error) {
              running.nativeDiagnostic = result.error;
              recordNativeEvidence(running, { kind: "completion-requested", reason: "agent-error" });
            } else recordNativeEvidence(running, { kind: "job-output-captured", output: result.output });
          }
        } else {
          const captured = observed.output ?? running.nativePartialCapture;
          if (captured) recordNativeEvidence(running, { kind: "job-output-captured", output: captured.output });
        }
        return;
      }
      if (observed && !running.nativeStopDeadline) throw new Error("Original Rex wrapper and native entry are absent, but no correlated wrapper exit was captured");
      if (running.nativeStopDeadline && Date.now() >= running.nativeStopDeadline) throw new Error("Rex native stop budget expired; original process closure unconfirmed");
      // Rex's Pi OSC status is not evidence about Claude auth or permissions.
      // The observer does not submit input or decide a job deadline.
    } catch (error) {
      running.nativeDiagnostic = rexCleanupDiagnostic(running, error);
      try { running.nativePartialCapture = readNativePartialCapture(running.nativeCapturePaths!); } catch {}
      return;
    }
    const remaining = running.nativeStopDeadline === undefined ? Infinity : Math.max(0, running.nativeStopDeadline - Date.now());
    await new Promise(resolve => setTimeout(resolve, Math.min(running.nativePollInterval ?? 1000, remaining)));
  }
}

function requestNativeStop(running: RunningSubagent, cause: "abort" | "terminate"): Promise<void> {
  if (running.nativeState?.process.status === "exited") return Promise.resolve();
  const deadline = nativeStopDeadline(running);
  return running.nativeControlPromise ??= (async () => {
    // Observe natural completion before treating a close as an interruption.
    const observed = observeRexNativeExit({ block: running.rexHost.block, runId: running.runId,
      start: running.rexProcess.wrapperStartFile, exit: running.rexNativeExitFile!, capture: running.nativeCapturePaths! },
    running.nativeProcessProbe, running.nativeCaptureRead);
    if (observed?.output) return;
    await withinNativeStopBudget(removeRexNativeBlock(running), deadline);
    running.terminationRequestState = "accepted";
    recordNativeEvidence(running, cause === "abort" ? { kind: "interrupt-requested", mode: "process-abort" }
      : { kind: "terminate-requested", mode: "process-signal" });
  })();
}

function ensureNativeObservation(running: RunningSubagent): Promise<void> {
  if (running.nativeState!.process.status === "exited") return Promise.resolve();
  return running.nativeObservation ??= observeRexNative(running).finally(() => { running.nativeObservation = undefined; });
}

async function watchNativeSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult> {
  const timeoutMs = running.nativeJob?.delegated ? running.nativeJob.timeoutMs : undefined;
  const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, getModuleAbortSignal(), ...(deadline ? [deadline] : [])]);
  const stop = () => {
    if (timeoutMs !== undefined && deadline?.aborted) recordNativeEvidence(running, { kind: "timeout-fired", timeoutMs });
    if (getModuleAbortSignal().aborted) running.nativeObserverDetached = true;
    void requestNativeStop(running, "abort").catch(error => { running.nativeDiagnostic = rexCleanupDiagnostic(running, error); });
  };
  if (combined.aborted) stop(); else combined.addEventListener("abort", stop, { once: true });
  try {
    await ensureNativeObservation(running);
    if (running.nativeObserverDetached && running.nativeControlPromise && running.nativeState!.process.status !== "exited") {
      try {
        const deadline = running.nativeStopDeadline!;
        await withinNativeStopBudget(running.nativeControlPromise, deadline);
        await withinNativeStopBudget(ensureNativeObservation(running), deadline);
      } catch (error) { running.nativeDiagnostic = rexCleanupDiagnostic(running, error); }
    }
  } finally { combined.removeEventListener("abort", stop); }
  let projection = projectAgentRunStatus(running.nativeState!);
  const captured = running.nativeCapture ?? (running.nativeJob?.delegated ? undefined : running.nativePartialCapture);
  const output = captured?.output ?? "";
  if (projection.terminal && projection.disposition !== "pending" && (running.nativeCapture
    || (running.nativeEntryProof?.state === "absent" && (running.rexNativeRemoved || running.nativeState!.control.status !== "none")))) {
    try { await closeOwnedSubagent(running); releaseRunningSubagent(running.id); }
    catch (error) {
      running.nativeDiagnostic = rexCleanupDiagnostic(running, error);
      recordNativeEvidence(running, { kind: "transport-failed", message: running.nativeDiagnostic });
      projection = projectAgentRunStatus(running.nativeState!);
    }
  }
  const completion = projectAgentRunCompletion(running.nativeState!, { output });
  return {
    name: running.name, task: running.task, runner: running.nativeJob!.nativeReference.runner, nativeReference: running.nativeJob!.nativeReference,
    hostEvidence: nativeHostEvidence(running), projection, completion,
    outputCapture: captured?.capture, outputFile: running.nativeCapturePaths!.stdout,
    summary: output || (projection.terminal ? `Native job ${projection.disposition}` : "Native observation unconfirmed; the owned run remains registered. Do not retry its launch."),
    exitCode: completion?.execution === "normal-exit" && running.rexNativeRemoved ? 0 : 1, elapsed: Math.floor((Date.now() - running.startTime) / 1000),
    errorMessage: running.nativeDiagnostic || completion?.errorMessage,
    nativeDiagnostics: [running.nativeDiagnostic, captured?.diagnostic ? `Native stderr: ${captured.diagnostic}` : undefined, completion?.errorMessage].filter(Boolean).join("\n") || undefined,
    ...(completion?.execution === "terminated" ? { error: "terminated" } : completion?.execution === "aborted" ? { error: "cancelled" } : {}),
  };
}

/** Watch a launched subagent until its foreground child has exited. */

async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
  dependencies: {
    visibleInterval?: number;
    processProbe?: (pid: number, signal: 0) => void;
    nativeCaptureRead?: typeof readNativeCapture;
  } = {},
): Promise<SubagentResult> {
  if (running.nativeJob) {
    running.nativeCaptureRead = dependencies.nativeCaptureRead;
    running.nativeProcessProbe = dependencies.processProbe;
    running.nativePollInterval = dependencies.visibleInterval ?? 1000;
    return watchNativeSubagent(running, signal);
  }
  const { name, task, surface, startTime, sessionFile } = running;
  const moduleSignal = getModuleAbortSignal();
  let terminalObserved = false;

  try {
    const combinedSignal = AbortSignal.any([signal, moduleSignal]);
    const observed = await waitForVisibleCompletion({
      state: running.completionState!,
      childSnapshotFile: running.childSnapshotFile!,
      wrapperExitFile: running.wrapperExitFile!,
      sessionFile,
      transcriptStartLine: running.transcriptStartLine,
      sessionRef: running.piSessionRef,
      signal: combinedSignal,
      interval: dependencies.visibleInterval ?? 1000,
      onTick() {
        observeRunningSubagent(running);
        const pid = running.completionState?.childPid;
        if (pid && !running.terminationRequestState
          && Date.now() - (running.rexObserved?.at ?? 0) >= 5000) {
          const sample: NonNullable<RunningSubagent["rexObserved"]> = { at: Date.now(), state: running.rexObserved?.state };
          running.rexObserved = sample;
          const publish = (state: RexBlockObservation | undefined) => {
            if (running.rexObserved !== sample || runningSubagents.get(running.id) !== running) return;
            const changed = sample.state?.blocked !== state?.blocked;
            sample.state = state;
            if (changed) updateWidget();
          };
          const startup = readWrapperStartRecord(running.rexProcess.wrapperStartFile, running.runId, running.rexHost.block);
          if (startup.ok) void observeRexBlock(running.rexHost, startup.value.wrapperPid).then(publish, () => publish(undefined));
          else publish(undefined);
        }
      },
      processProbe: dependencies.processProbe,
      rexProcess: running.rexProcess,
    });

    terminalObserved = true;
    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    // Pi completion is delivered only after the shared lifecycle reaches a
    // terminal projection backed by correlated process-exit evidence.
    const completion = observed.completion;
    const exitCode = completionExitCode(completion);
    const controlError = completion.execution === "terminated" ? "terminated"
      : completion.execution === "aborted" ? "cancelled"
      : undefined;
    const partialOutput = completion.output ? `\n\nPartial output:\n${completion.output}` : "";
    const summary = controlError === "terminated" ? `Subagent terminated by parent request.${partialOutput}`
      : controlError === "cancelled" ? `Subagent cancelled by parent session.${partialOutput}`
      : completion.output || (completion.errorMessage
        ? `Subagent error: ${completion.errorMessage}`
        : exitCode !== 0 ? "Sub-agent exited abnormally" : "Sub-agent exited without new output");
    if (!running.terminationRequestState) await closeOwnedSubagent(running);

    return {
      name, task, summary, sessionFile, exitCode, elapsed,
      ping: observed.payload?.kind === "ping" ? { name: observed.payload.name, message: observed.payload.message } : undefined,
      ...(controlError ? { error: controlError } : {}),
      ...(completion.errorMessage ? { errorMessage: completion.errorMessage } : {}),
    };
  } catch (err: any) {
    const watcherAborted = signal.aborted;
    const moduleAborted = moduleSignal.aborted;
    let paneCloseError: string | undefined;
    if (watcherAborted || moduleAborted) {
      try {
        await closeOwnedSubagent(running);
        await assertRexProcessExited(running);
      } catch (error) {
        paneCloseError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      }
    }
    const abortDetails = [
      watcherAborted
        ? `watcher=${String(signal.reason ?? "aborted")}`
        : "watcher=active",
      moduleAborted
        ? `module=${String(moduleSignal.reason ?? "aborted")}`
        : "module=active",
    ].join(", ");
    const errorMessage = err?.message ?? String(err);
    const terminatedByParent =
      watcherAborted && String(signal.reason ?? "") === "terminated_by_parent";
    const summaryLines = [
      terminatedByParent
        ? "Subagent terminated by parent request."
        : `Subagent watcher error: ${errorMessage}`,

      `Abort state: ${abortDetails}`,
      `Surface: ${surface}`,
      running.launchScriptFile ? `Launch script: ${running.launchScriptFile}` : undefined,
      paneCloseError ? `Rex block cleanup failed: ${paneCloseError}` : undefined,
    ].filter((line): line is string => line != null);

    return {
      name,
      task,
      summary: summaryLines.join("\n"),
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: terminatedByParent ? "terminated" : watcherAborted ? "cancelled" : errorMessage,
      sessionFile, sessionFileExists: existsSync(sessionFile),
      failureContext: {
        surface,
        launchScriptFile: running.launchScriptFile,
        activityFile: running.activityFile,
        watcherAborted,
        watcherAbortReason: signal.reason == null ? undefined : String(signal.reason),
        moduleAborted,
        moduleAbortReason: moduleSignal.reason == null ? undefined : String(moduleSignal.reason),
      },
    };
  } finally {
    if (!running.rexCleanupError && (terminalObserved || signal.aborted || moduleSignal.aborted)) {
      releaseRunningSubagent(running.id);
    }
  }
}

export default function subagentsExtension(pi: ExtensionAPI) {
  let acp: ReturnType<typeof createAcpBackend> | undefined;
  // Cached extension modules are instantiated again after /new, /resume, and
  // /fork. The old runtime aborts its poll controller during session_shutdown;
  // re-arm it before the replacement runtime starts accepting tool calls.
  pi.on("session_start", (_event, ctx) => {
    const controller = ensureModuleAbortController();
    acp?.dispose();
    const backend = createAcpBackend((message, options) => pi.sendMessage(message, options), beginOwnedLaunch);
    acp = backend;
    controller.signal.addEventListener("abort", () => backend.dispose(), { once: true });
    latestCtx = ctx;
    sessionActive = true;
    setDirectChildCountProvider(() => runningSubagents.size + pendingOwnedLaunches + unconfirmedRexLaunches.size);
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", async (event, _ctx) => {
    acp?.dispose();
    acp = undefined;
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }
    abortModulePolls(`session_shutdown:${event.reason}`);
    try {
      const failures = await shutdownOwnedSubagents(event.reason);
      if (failures.length > 0) {
        console.error(`Failed to close directly owned subagents during session shutdown: ${failures.join("; ")}`);
      }
    } finally {
      // The runtime is invalid past this point. Drop the captured ctx and mark the
      // session inactive so deferred callbacks short-circuit instead of throwing.
      sessionActive = false;
      latestCtx = null;
      setDirectChildCountProvider(null);
    }
  });

  // Tools denied via PI_DENY_TOOLS env var (set by parent agent based on frontmatter)
  const deniedTools = new Set(
    (process.env.PI_DENY_TOOLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const shouldRegister = (name: string) => !deniedTools.has(name);

  // ── subagent tool ──
  if (shouldRegister("subagent"))
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Launch a subagent using its configured runner, or connect to an explicitly configured ACP profile. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Launch a subagent using its configured runner, or connect to an ACP profile. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (params.acpProfile !== undefined) {
          if (!Value.Check(SubagentParams, params)) throw new Error("Invalid ACP dispatch parameters.");
          if (!acp) throw new Error("ACP requires an active parent session.");
          return acp.launch(params);
        }
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        if (!isRexBlockId(process.env.REX_BLOCK)) return rexUnavailableResult();

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // Reserve direct ownership before host creation so an enclosing parent
        // cannot exit or be hard-terminated during the launch window.
        const finishOwnedLaunch = beginOwnedLaunch();
        let running: RunningSubagent;
        try {
          running = await launchSubagent(params, ctx, { skillCatalog: pi.getCommands?.() ?? [] });
          registerRunningSubagent(running);
        } finally {
          finishOwnedLaunch();
        }

        // Create a separate AbortController for the watcher
        // (the tool's signal completes when we return)
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        // Start widget refresh and status supervision when the first agent launches.
        // If setup fails after registration, remove the active run before surfacing
        // the launch failure so its blocked activation cannot leak.
        try {
          startWidgetRefresh();
          startStatusRefresh(pi);
        } catch (error) {
          watcherAbort.abort("launch_setup_failed");
          try {
            await closeOwnedSubagent(running);
            await assertRexProcessExited(running);
            releaseRunningSubagent(running.id);
          } catch {}
          throw error;
        }

        // Fire-and-forget: start watching in background
        watchSubagent(running, watcherAbort.signal)
          .then((result) => {
            updateWidget(); // reflect removal from Map immediately

            if (result.ping) {
              // Subagent is requesting help — steer a ping message with session path for resume
              const sessionRef = `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`;
              sendIfActive(pi,
                {
                  customType: "subagent_ping",
                  content: `Sub-agent "${result.ping.name}" needs help (${formatElapsed(result.elapsed)}):\n\n${result.ping.message}${sessionRef}`,
                  display: true,
                  details: {
                    name: result.ping.name,
                    message: result.ping.message,
                    agent: running.agent,
                    sessionFile: result.sessionFile,
                  },
                },
                { triggerTurn: true, deliverAs: "steer" },
              );
              return;
            }

            const presentation = resolveResultPresentation(result, running.name);

            sendIfActive(pi,
              {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: projectResultDetails(result, {
                  name: running.name,
                  task: running.task,
                  agent: running.agent,
                }),
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          })
          .catch((err) => {
            updateWidget();
            sendIfActive(pi,
              {
                customType: "subagent_result",
                content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name: running.name, task: running.task, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          });

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.\n\n` +
                `ID: ${running.id}\nSurface: ${running.surface}` +
                (running.nativeJob ? `\nRunner: ${running.nativeJob.nativeReference.runner === 'agy' ? 'Antigravity' : 'Claude'} over Rex (one-shot; resume unsupported${running.nativeJob.delegated ? '; harness permissions' : ''})`
                  : `\nSession: ${running.sessionFile}`),
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            surface: running.surface,
            ...(running.nativeJob ? { runner: running.nativeJob.nativeReference.runner, capabilities: running.nativeJob.delegated ? rexDelegatedCapabilities : rexNativeCapabilities,
              nativeReference: running.nativeJob.nativeReference, hostEvidence: nativeHostEvidence(running) } : { sessionFile: running.sessionFile }),
            launchScriptFile: running.launchScriptFile,
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const name = typeof partialArgs.name === "string" && partialArgs.name ? partialArgs.name : "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        const agent = typeof partialArgs.agent === "string" && partialArgs.agent
          ? theme.fg("dim", ` (${partialArgs.agent})`)
          : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "▸ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagent_interrupt tool ──
  if (shouldRegister("subagent_interrupt"))
    pi.registerTool({
      name: "subagent_interrupt",
      label: "Interrupt Subagent",
      description:
        "Send Escape to a Pi turn or request ACP cancellation by exact run ID. This returns a local acknowledgement, not proof that a turn or process stopped.",
      promptSnippet: "Interrupt a Pi turn or request ACP cancellation by exact run ID.",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Exact running subagent id" })),
        name: Type.Optional(Type.String({ description: "Exact running subagent display name" })),
      }),

      async execute(_toolCallId, params) {
        return acp?.control(params, "interrupt") ?? handleSubagentInterrupt(params);
      },

      renderCall(args, theme) {
        const target = args.id ? `${args.id}` : args.name ?? "(unknown)";
        return new Text(
          theme.fg("accent", "▸") +
            " " +
            theme.fg("toolTitle", theme.bold(target)) +
            theme.fg("dim", " — interrupt turn"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        if (details?.status === "interrupt_requested") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? details.id ?? "subagent")) +
              theme.fg("dim", " — interrupt requested"),
            0,
            0,
          );
        }

        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagent_terminate tool ──
  if (shouldRegister("subagent_terminate"))
    pi.registerTool({
      name: "subagent_terminate",
      label: "Terminate Subagent",
      description:
        "Request a hard stop on a running owned subagent. For a managed ACP worker this requests closure of its Rex block. " +
        "A close acknowledgement or block removal does not prove process exit.",
      promptSnippet:
        "Request a hard stop by closing a running subagent's pane. Pi-backed watchers remain registered until correlated process-exit proof arrives. " +
        "Use when an autonomous child must be stopped rather than merely interrupting its active model turn.",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Exact running subagent id" })),
        name: Type.Optional(Type.String({ description: "Exact running subagent display name" })),
      }),

      async execute(_toolCallId, params) {
        return acp?.control(params, "terminate") ?? handleSubagentTerminate(params);
      },

      renderCall(args, theme) {
        const target = args.id ? `${args.id}` : args.name ?? "(unknown)";
        return new Text(
          theme.fg("error", "■") +
            " " +
            theme.fg("toolTitle", theme.bold(target)) +
            theme.fg("dim", " — terminate"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        if (details?.status !== "terminated") return new Text(theme.fg("dim", text), 0, 0);
        return new Text(
          theme.fg("error", "■") +
            " " +
            theme.fg("toolTitle", theme.bold(details.name ?? details.id ?? "subagent")) +
            theme.fg("dim", " — terminated"),
          0,
          0,
        );
      },
    });

  if (shouldRegister("subagent") && shouldRegister("subagent_capabilities"))
    pi.registerTool({
      name: "subagent_capabilities",
      label: "Subagent Capabilities",
      description: "Discover configured subagent roles, ACP profiles, and the parent's Pi models without launching workers. Use search to narrow selection; final preflight runs at dispatch.",
      promptSnippet: "Discover configured subagent targets and known blockers before choosing one.",
      parameters: Type.Object({ search: Type.Optional(Type.String({ maxLength: 80 })) }, { additionalProperties: false }),
      async execute(_id, { search }, _signal, _update, ctx) {
        const notices: string[] = [];
        let agents: ListedAgentDefinition[] = [];
        try { agents = discoverAgentDefinitions(agentDefinitionDirs(ctx.cwd)); }
        catch { notices.push("Agent definitions could not be read."); }
        const acpCatalog = acp?.catalog();
        if (acpCatalog?.notice) notices.push(acpCatalog.notice);
        type Choice = { model: { provider: string; id: string }; thinkingLevel?: string };
        let models: readonly Choice[] = [];
        let usingScopedModels = false;
        try {
          const scoped = (ctx as ExtensionContext & { scopedModels?: readonly Choice[] }).scopedModels;
          usingScopedModels = !!scoped?.length;
          models = usingScopedModels ? scoped! : (ctx.modelRegistry?.getAvailable() ?? []).map(model => ({ model }));
        } catch { notices.push("The parent Pi model inventory could not be read."); }
        const catalog = buildSubagentCatalog({
          snapshot: {
            rexParent: isRexBlockId(process.env.REX_BLOCK),
            persistent: !!ctx.sessionManager.getSessionFile(), callerRole: process.env.PI_SUBAGENT_AGENT,
            path: process.env.PATH, denyTools: process.env.PI_DENY_TOOLS,
          },
          agents, acp: acpCatalog?.entries ?? [], models, usingScopedModels, search, notices,
        });
        return { content: [{ type: "text", text: JSON.stringify(catalog, null, 2) }], details: catalog };
      },
    });

  // ── subagents_list tool ──
  if (shouldRegister("subagents_list"))
    pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // ── subagent_resume tool ──
  if (shouldRegister("subagent_resume"))
    pi.registerTool({
      name: "subagent_resume",
      label: "Resume Subagent",
      description:
        "Resume a Pi subagent in Rex from its recorded sessionPath. Native and ACP sessions cannot be resumed here. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
        "Use when a sub-agent was cancelled or needs follow-up work.",
      promptSnippet:
        "Resume a Pi subagent in Rex from its recorded sessionPath. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
        "Use when a sub-agent was cancelled or needs follow-up work.",
      parameters: Type.Object({
        sessionPath: Type.String({ description: "Recorded Pi subagent session .jsonl path" }),
        name: Type.Optional(
          Type.String({ description: "Display name for the Rex block. Default: 'Resume'" }),
        ),
        message: Type.Optional(
          Type.String({
            description: "Optional message to send after resuming (e.g. follow-up instructions)",
          }),
        ),
        autoExit: Type.Optional(
          Type.Boolean({
            description:
              "Whether the resumed session should automatically exit after completing its response. Defaults to true for autonomous follow-up work; set false for interactive resumed sessions.",
          }),
        ),
      }, { additionalProperties: false }),

      renderCall(args, theme) {
        const name = args.name ?? "Resume";
        const text =
          "▸ " +
          theme.fg("toolTitle", theme.bold(name)) +
          theme.fg("dim", " — resuming session");
        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "Resume";

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        for (const key of Object.keys(params)) if (!["sessionPath", "name", "message", "autoExit"].includes(key)) {
          throw new Error(`Unknown Pi resume field '${key}'`);
        }
        const sessionPath = normalizeOptionalString(params.sessionPath);
        if (!sessionPath) throw new Error("Pi resume requires a sessionPath");
        const message = normalizeOptionalString(params.message) ? params.message : undefined;
        params = { ...params, message };
        const name = params.name ?? "Resume";
        const { autoExit, interactive } = resolveResumeLaunchBehavior(params);
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        if (!isRexBlockId(process.env.REX_BLOCK)) return rexUnavailableResult();

        if (!existsSync(sessionPath)) {
          return {
            content: [
              { type: "text", text: `Error: session file not found: ${sessionPath}` },
            ],
            details: { error: "session not found" },
          };
        }

        let resumePolicy: ResumePolicy;
        try {
          resumePolicy = readResumePolicy(sessionPath);
        } catch (error) {
          return {
            content: [{
              type: "text",
              text: `Error: cannot resume without trusted launch policy: ${error instanceof Error ? error.message : String(error)}`,
            }],
            details: { error: "invalid resume policy" },
          };
        }
        if (!existsSync(resumePolicy.cwd) || !existsSync(resumePolicy.agentDir)) {
          return {
            content: [{
              type: "text",
              text: "Error: cannot resume because the recorded working directory or agent configuration root no longer exists.",
            }],
            details: { error: "resume policy path missing" },
          };
        }

        const rexLaunch = await resolveRexConnection();

        // Record the raw nonempty-line offset before resuming so extraction only
        // sees transcript entries appended by this run.
        const transcriptStartLine = countNonemptyLines(sessionPath);
        const sessionId = ctx.sessionManager.getSessionId();
        const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
        const activityFile = getSubagentActivityFile(artifactDir, id);
        const completionPaths = buildVisibleCompletionPaths(artifactDir, id);
        mkdirSync(dirname(activityFile), { recursive: true });

        // Build pi resume command from the immutable authority captured by the
        // original child process. Display name and auto-exit are run-local only.
        const parts = ["pi", "--session", shellEscape(sessionPath)];
        const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
        parts.push("-e", shellEscape(subagentDonePath));
        parts.push("--tools", shellEscape(resumePolicy.activeTools.join(",")));

        let resumeSystemPromptFile: string | undefined;
        if (resumePolicy.systemPrompt?.mode && resumePolicy.systemPrompt.text) {
          resumeSystemPromptFile = join(artifactDir, "context", `resume-policy-${id}.md`);
          mkdirSync(dirname(resumeSystemPromptFile), { recursive: true });
          writeFileSync(resumeSystemPromptFile, resumePolicy.systemPrompt.text, "utf8");
          parts.push(
            resumePolicy.systemPrompt.mode === "replace" ? "--system-prompt" : "--append-system-prompt",
            shellEscape(resumeSystemPromptFile),
          );
        }

        let resumeMsgFile: string | undefined;
        if (params.message) {
          const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          resumeMsgFile = join(
            artifactDir,
            "subagent-resume",
            `${name
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, "")
              .replace(/\s+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "") || "resume"}-${msgTimestamp}.md`,
          );
          mkdirSync(dirname(resumeMsgFile), { recursive: true });
          writeFileSync(resumeMsgFile, params.message, "utf8");
          parts.push(shellEscape(`@${resumeMsgFile}`));
        }

        const resumeEnvParts: string[] = [
          `PI_CODING_AGENT_DIR=${shellEscape(resumePolicy.agentDir)}`,
          `PI_SUBAGENT_NAME=${shellEscape(name)}`,
          `PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`,
          `PI_SUBAGENT_ID=${shellEscape(id)}`,
          `PI_SUBAGENT_COMPLETION_FILE=${shellEscape(completionPaths.childSnapshot)}`,
          `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`,
        ];
        resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellEscape(resumePolicy.agent ?? "")}`);
        resumeEnvParts.push(`PI_DENY_TOOLS=${shellEscape(resumePolicy.deniedTools.join(","))}`);
        resumeEnvParts.push(`${RESUME_POLICY_ENV}=''`);
        resumeEnvParts.push(`${RESUME_POLICY_RESTORE_ENV}=1`);
        resumeEnvParts.push(`PI_SUBAGENT_AUTO_EXIT=${autoExit ? "1" : "0"}`);
        resumeEnvParts.push('PI_SUBAGENT_SURFACE="$REX_BLOCK"');
        const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

        const finishOwnedLaunch = beginOwnedLaunch();
        let launchScriptFile: string;
        let rexHost: RexHostRef;
        const wrapperStartFile = join(artifactDir, "subagent-completion", `${id}.wrapper-start.json`);
        try {
          const command = buildVisibleWrapperCommand({
            piCommand: `cd ${shellEscape(resumePolicy.cwd)} && ${resumeEnvPrefix}${parts.join(" ")}`,
            runId: id,
            wrapperExitFile: completionPaths.wrapperExit,
            wrapperStartFile, nodeExecutable: requireRexNode(),
          });
          launchScriptFile = join(
            artifactDir,
            "subagent-scripts",
            `${name
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, "")
              .replace(/\s+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "") || "resume"}-resume-${Date.now()}.sh`,
          );
          rexHost = await launchOwnedRexRun(rexLaunch, { runId: id, name, interactive,
            cwd: resumePolicy.cwd, script: launchScriptFile, command });
        } catch (error) {
          finishOwnedLaunch();
          throw error;
        }

        // Register as a running subagent for widget tracking
        const running: RunningSubagent = {
          id,
          runId: id,
          name,
          task: params.message ?? "resumed session",
          agent: resumePolicy.agent ?? undefined,
          surface: rexHost.block,
          startTime,
          sessionFile: sessionPath,
          piSessionRef: sessionPath,
          rexHost,
          rexProcess: { block: rexHost.block, wrapperStartFile },
          transcriptStartLine,
          completionState: createVisibleCompletionState(id),
          childSnapshotFile: completionPaths.childSnapshot,
          wrapperExitFile: completionPaths.wrapperExit,
          launchScriptFile,
          activityFile,
          interactive,
          canSpawnDirectChildren: resumePolicyCanSpawn(resumePolicy),
          statusState: createStatusState({
            source: "pi",
            startTimeMs: startTime,
          }),
        };
        registerRunningSubagent(running);
        finishOwnedLaunch();

        // Fire-and-forget watcher
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        try {
          startWidgetRefresh();
          startStatusRefresh(pi);
        } catch (error) {
          watcherAbort.abort("launch_setup_failed");
          try {
            await closeOwnedSubagent(running);
            await assertRexProcessExited(running);
            releaseRunningSubagent(running.id);
          } catch {}
          throw error;
        }

        watchSubagent(running, watcherAbort.signal)
          .then((result) => {
            updateWidget();

            if (result.ping) {
              const sessionRef = `\n\nSession: ${sessionPath}\nResume: pi --session ${sessionPath}`;
              sendIfActive(pi,
                {
                  customType: "subagent_ping",
                  content: `Sub-agent "${result.ping.name}" needs help (${formatElapsed(result.elapsed)}):\n\n${result.ping.message}${sessionRef}`,
                  display: true,
                  details: {
                    name: result.ping.name,
                    message: result.ping.message,
                    sessionFile: sessionPath,
                  },
                },
                { triggerTurn: true, deliverAs: "steer" },
              );
              return;
            }

            const presentation = resolveResultPresentation(result, name);

            sendIfActive(pi,
              {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: projectResultDetails(result, {
                  name,
                  task: params.message ?? "resumed session",
                  sessionFile: sessionPath,
                }),
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          })
          .catch((err) => {
            updateWidget();
            sendIfActive(pi,
              {
                customType: "subagent_result",
                content: `Resume error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          });

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.` }],
          details: {
            id,
            name,
            sessionPath,
            agent: resumePolicy.agent ?? undefined,
            launchScriptFile,
            status: "started",
          },
        };
      },
    });

  // /iterate command — fork the session into a subagent
  pi.registerCommand("iterate", {
    description: "Fork session into a subagent for focused work (bugfixes, iteration)",
    handler: async (args, _ctx) => {
      const task = args.trim() || "";
      const toolCall = task
        ? `Use subagent to fork a session. fork: true, name: "Iterate", task: ${JSON.stringify(task)}`
        : `Use subagent to fork a session. fork: true, name: "Iterate", task: "The user wants to do some hands-on work. Help them with whatever they need."`;
      pi.sendUserMessage(toolCall);
    },
  });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const isAcp = details.backend === "acp";
        const rexIssue = !isAcp || !details.rexJob ? "" :
          details.workerExit?.status !== "exited" ? " (Rex exit unconfirmed)" :
          details.workerExit.exitCode !== 0 ? ` (Rex exit ${details.workerExit.exitCode})` :
          details.forwardCleanup?.status === "unconfirmed" ? " (forward cleanup unconfirmed)" : "";
        const presentation = isAcp ? {
          failed: details.status !== "completed" || rexIssue !== "",
          status: String(details.status ?? "unknown").replaceAll("_", " ") + rexIssue,
        } : describeResultPresentation({
          exitCode,
          elapsed: details.elapsed ?? 0,
          summary: "",
          error: details.error,
          errorMessage: details.errorMessage,
        }, name);
        const bgFn = presentation.failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const icon = presentation.failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const status = presentation.status;
        const target = isAcp ? `ACP ${details.profile}` : details.agent;
        const agentTag = target ? theme.fg("dim", ` (${target})`) : "";

        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;
        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove session ref and leading label for display)
        const summary = "headline" in presentation ? rawContent
          .replace(/\n\nSession: .+\nResume: .+$/, "")
          .replace(`${presentation.headline}\n\n`, "") : rawContent;

        // Build content for the box
        const contentLines = [header];

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
            contentLines.push(theme.fg("dim", `Resume:  pi --session ${details.sessionFile}`));
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_ping message renderer ──
  pi.registerMessageRenderer("subagent_ping", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— needs help")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.message ?? "");
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
          }
        } else {
          const preview = (details.message ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // /plan command — start the full planning workflow
  pi.registerCommand("plan", {
    description: "Start a planning session: /plan <what to build>",
    handler: async (args, ctx) => {
      const task = args.trim();
      if (!task) {
        ctx.ui.notify("Usage: /plan <what to build>", "warning");
        return;
      }

      // Load the plan skill from the subagents extension directory
      const planSkillPath = join(SUBAGENTS_DIR, "plan-skill.md");
      let content = readFileSync(planSkillPath, "utf8");
      content = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
      pi.sendUserMessage(
        `<skill name="plan" location="${planSkillPath}">\n${content.trim()}\n</skill>\n\n${task}`,
      );
    },
  });
}
