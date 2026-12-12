import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { NormalizedAgentDefinition } from "pi-agent-execution";

const MAX_ROWS = 24;
const READ_ONLY_CLAUDE_TOOLS = ["Read", "Glob", "Grep"];

export function canUseRestrictedClaudeOnRex(definition: NormalizedAgentDefinition): boolean {
  const policy = definition.native;
  return definition.runner === "claude" && policy?.nativeTools !== undefined &&
    [...policy.nativeTools, ...policy.allow].every((tool) => READ_ONLY_CLAUDE_TOOLS.includes(tool)) &&
    Object.keys(policy.mcp).length === 0 && policy.permissionMode === "dontAsk";
}

export type AcpCatalogEntry = {
  name: string;
  placement: "rex-local" | "rex-remote" | "external-socket";
  blockers: string[];
};

type Snapshot = {
  rexParent: boolean;
  persistent: boolean;
  callerRole?: string;
  path?: string;
  denyTools?: string;
};

type AgentCandidate = {
  name: string;
  definition: NormalizedAgentDefinition;
  disableModelInvocation: boolean;
};

type ModelCandidate = { model: { provider: string; id: string }; thinkingLevel?: string };

type Controls = {
  interrupt: "escape" | "acp-cancel" | "unsupported";
  terminate: "owned-job" | "rex-close-request" | "external-owner";
  resume: "pi-session" | "unsupported";
};

type Target = {
  id: string;
  runner: string;
  dispatch: { agent: string } | { acpProfile: string };
  providerRoute: string | null;
  configuredModel: string | null;
  configuredThinking: string | null;
  requiredRunnerVersion?: string;
  placement: string;
  permissionPolicy: string;
  status: "unavailable" | "preflight_required";
  blockers: string[];
  controls: Controls;
};

function executableOnPath(name: string, path = ""): boolean {
  return path.split(delimiter).filter(isAbsolute).some((dir) => {
    try {
      const file = join(dir, name);
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
      return true;
    } catch { return false; }
  });
}

function visibleText(value: string, max = 160): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, max);
}

export function buildSubagentCatalog(input: {
  snapshot: Snapshot;
  agents: readonly AgentCandidate[];
  acp: readonly AcpCatalogEntry[];
  models: readonly ModelCandidate[];
  usingScopedModels: boolean;
  search?: string;
  notices?: string[];
}) {
  const { rexParent, persistent, callerRole, path, denyTools } = input.snapshot;
  const backend = rexParent ? "rex" : null;
  const targets: Target[] = [];
  const executable = new Map<string, boolean>();
  for (const agent of input.agents) {
    if (agent.disableModelInvocation || agent.name.length > 160 || visibleText(agent.name) !== agent.name) continue;
    const definition = agent.definition;
    const runner = definition.runner ?? "pi";
    const native = runner !== "pi";
    const delegated = definition.delegated !== undefined;
    const blockers: string[] = [];
    if (!persistent) blockers.push("Visible or native roles require a persistent Pi parent session.");
    if (!rexParent) blockers.push("The current caller has no Rex block identity.");
    if (agent.name === callerRole) blockers.push("A running role cannot delegate to itself.");

    if (native) {
      if (delegated && denyTools?.trim()) blockers.push("A harness-permission job cannot inherit the parent's tool deny list.");
      if (!delegated && !canUseRestrictedClaudeOnRex(definition)) {
        blockers.push("This native policy does not have a Rex adapter.");
      }
      if (runner === "claude" || runner === "agy") {
        if (!executable.has(runner)) executable.set(runner, executableOnPath(runner, path));
        if (!executable.get(runner)) blockers.push(`No ${runner} executable found on the parent PATH.`);
      }
    }

    const model = definition.model ? visibleText(definition.model) : null;
    const provider = runner === "pi" && model?.includes("/") ? model.split("/", 1)[0] : null;
    targets.push({
      id: `agent:${agent.name}`, runner, dispatch: { agent: agent.name },
      providerRoute: native ? `native:${runner}` : provider ? `pi:${provider}` : null,
      configuredModel: model, configuredThinking: definition.thinking ?? null,
      ...((definition.delegated ?? definition.native) && { requiredRunnerVersion: (definition.delegated ?? definition.native)!.runnerVersion }),
      placement: backend === "rex" ? "rex-local" : "none",
      permissionPolicy: delegated ? "native-harness" : native ? "native-profile" : "pi-role",
      status: blockers.length ? "unavailable" : "preflight_required", blockers,
      controls: {
        interrupt: native ? "unsupported" : "escape", terminate: "owned-job",
        resume: native ? "unsupported" : "pi-session",
      },
    });
  }
  for (const profile of input.acp) {
    const managed = profile.placement !== "external-socket";
    const blockers = [...profile.blockers];
    if (profile.placement === "rex-local" && !rexParent) blockers.push("Managed local ACP needs a Rex parent block.");
    targets.push({
      id: `acp:${profile.name}`, runner: "acp", dispatch: { acpProfile: profile.name },
      providerRoute: null, configuredModel: null, configuredThinking: null, placement: profile.placement,
      permissionPolicy: "acp-client-denies-requests", status: blockers.length ? "unavailable" : "preflight_required", blockers,
      controls: { interrupt: "acp-cancel", terminate: managed ? "rex-close-request" : "external-owner", resume: "unsupported" },
    });
  }

  const query = input.search?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const matches = (fields: (string | null | undefined)[]) => query.every(word => fields.some(value => value?.toLowerCase().includes(word)));
  const matchingTargets = targets.filter(target => matches([target.id, target.runner, target.providerRoute, target.configuredModel, target.configuredThinking]))
    .sort((a, b) => Number(a.status === "unavailable") - Number(b.status === "unavailable") || a.id.localeCompare(b.id));
  const matchingModels = input.models.filter(({ model }) => visibleText(model.provider, 256) === model.provider &&
    visibleText(model.id, 256) === model.id && matches([model.provider, model.id])).map(({ model, thinkingLevel }) => ({
    provider: model.provider, model: model.id, ...(thinkingLevel && { thinking: visibleText(thinkingLevel) }),
  }));
  return {
    version: 1, backend, targets: matchingTargets.slice(0, MAX_ROWS),
    omittedTargets: Math.max(0, matchingTargets.length - MAX_ROWS),
    piModels: matchingModels.slice(0, MAX_ROWS), modelScope: input.usingScopedModels ? "parent-scoped" : "parent-registry",
    omittedPiModels: Math.max(0, matchingModels.length - MAX_ROWS),
    notices: [
      "Catalog only: no worker, provider, native version check, or ACP handshake was run. Dispatch validates trust, identity, versions, and permitted options.",
      "Provider routes identify configured harnesses or Pi selectors, not the model that executed. No permission or filesystem isolation is certified here.",
      ...(input.notices ?? []),
    ],
  };
}
