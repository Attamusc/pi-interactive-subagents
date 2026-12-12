import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fakeRexControl } from "./rex-control-fixture.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

import {
  getLeafId,
  getNewEntries,
  findLastAssistantMessage,
  appendBranchSummary,
  copySessionFile,
  mergeNewEntries,
  seedSubagentSessionFile,
} from "../pi-extension/subagents/session.ts";

import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  forceStatusFinishing,
  formatStatusAggregate,
  formatStatusLine,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
  parseStatusConfig,
} from "../pi-extension/subagents/status.ts";
import {
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";
import { buildVisibleCompletionPaths, createChildCompletionRecorder } from "../pi-extension/subagents/completion.ts";
import { createVisibleCompletionState } from "../pi-extension/subagents/completion-watch.ts";
import subagentDoneExtension, {
  shouldMarkUserTookOver,
  shouldAutoExitOnAgentSettled,
  findLatestAssistantError,
} from "../pi-extension/subagents/subagent-done.ts";

// --- Helpers ---

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "subagents-test-"));
}

function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

function withTempDir(run: (dir: string) => void) {
  const dir = createTestDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("agent definition contracts", () => {
  it("grants explicitly referenced tools", () => {
    const agentDir = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");
    const failures: string[] = [];

    for (const file of readdirSync(agentDir).filter((name) => name.endsWith(".md"))) {
      const source = readFileSync(join(agentDir, file), "utf8");
      const frontmatterEnd = source.indexOf("---", 3);
      const frontmatter = source.slice(3, frontmatterEnd);
      const body = source.slice(frontmatterEnd + 3);
      const tools = frontmatter.match(/^tools:\s*(.+)$/m)?.[1]
        .split(",")
        .map((tool) => tool.trim());
      if (!tools) continue;

      if (/\btodo(?:\(|'s|\s+acceptance criteria)/i.test(body) && !tools.includes("todo")) {
        failures.push(`${file} references todos but omits todo`);
      }
      if (/(?:`write` tool|write tool|write your report)/i.test(body) && !tools.includes("write")) {
        failures.push(`${file} requires report output but omits write`);
      }
    }

    assert.deepEqual(failures, []);
  });
});

function createMockExtensionApi() {
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredMessageRenderers: Array<any> = [];
  const registeredHandlers = new Map<string, Array<any>>();
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  return {
    registeredTools,
    registeredCommands,
    registeredMessageRenderers,
    registeredHandlers,
    sentUserMessages,
    sentMessages,
    api: {
      events: {
        emit() {},
        on() {
          return () => {};
        },
      },
      on(event: string, handler: any) {
        const handlers = registeredHandlers.get(event) ?? [];
        handlers.push(handler);
        registeredHandlers.set(event, handlers);
      },
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerShortcut() {},
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
      },
      getAllTools() {
        return [];
      },
    } as any,
  };
}

function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}


function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function withIsolatedAgentEnv(
  fn: (paths: {
    projectDir: string;
    projectAgentsDir: string;
    globalDir: string;
    globalAgentsDir: string;
  }) => Promise<void> | void,
) {
  const root = createTestDir();
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousDenyTools = process.env.PI_DENY_TOOLS;
  const projectDir = join(root, "project");
  const projectAgentsDir = join(projectDir, ".pi", "agents");
  const globalDir = join(root, "global");
  const globalAgentsDir = join(globalDir, "agents");

  mkdirSync(projectAgentsDir, { recursive: true });
  mkdirSync(globalAgentsDir, { recursive: true });
  process.chdir(projectDir);
  process.env.PI_CODING_AGENT_DIR = globalDir;
  delete process.env.PI_DENY_TOOLS;

  try {
    await fn({ projectDir, projectAgentsDir, globalDir, globalAgentsDir });
  } finally {
    process.chdir(previousCwd);
    restoreEnvVar("PI_CODING_AGENT_DIR", previousAgentDir);
    restoreEnvVar("PI_DENY_TOOLS", previousDenyTools);
    rmSync(root, { recursive: true, force: true });
  }
}
const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };
const MODEL_CHANGE = { type: "model_change", id: "mc-001", parentId: null };
const USER_MSG = {
  type: "message",
  id: "user-001",
  parentId: "mc-001",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello, plan something" }],
  },
};
const ASSISTANT_MSG = {
  type: "message",
  id: "asst-001",
  parentId: "user-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here is my plan..." }],
  },
};
const ASSISTANT_MSG_2 = {
  type: "message",
  id: "asst-002",
  parentId: "asst-001",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Let me think..." },
      { type: "text", text: "Updated plan with details." },
    ],
  },
};
const TOOL_RESULT = {
  type: "message",
  id: "tool-001",
  parentId: "asst-001",
  message: {
    role: "toolResult",
    toolCallId: "tc-001",
    toolName: "bash",
    content: [{ type: "text", text: "output here" }],
  },
};

// --- Tests ---

describe("session.ts", () => {
  let dir: string;

  before(() => {
    dir = createTestDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("getLeafId", () => {
    it("returns last entry id", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(getLeafId(file), "asst-001");
    });

    it("returns null for empty file", () => {
      const file = join(dir, "empty.jsonl");
      writeFileSync(file, "");
      assert.equal(getLeafId(file), null);
    });
  });

  describe("getNewEntries", () => {
    it("returns entries after a given line", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].id, "user-001");
      assert.equal(entries[1].id, "asst-001");
    });

    it("returns empty array when no new entries", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 0);
    });
  });

  describe("findLastAssistantMessage", () => {
    it("finds last assistant text", () => {
      const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips thinking blocks, gets text only", () => {
      const entries = [ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips tool results", () => {
      const entries = [ASSISTANT_MSG, TOOL_RESULT] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Here is my plan...");
    });

    it("returns null when no assistant messages", () => {
      const entries = [USER_MSG] as any[];
      assert.equal(findLastAssistantMessage(entries), null);
    });

    it("returns null for empty array", () => {
      assert.equal(findLastAssistantMessage([]), null);
    });

    it("skips empty assistant messages and returns real content above", () => {
      const realMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Real summary content." }],
        },
      };
      const emptyMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
        },
      };
      const entries = [realMsg, emptyMsg] as any[];
      assert.equal(findLastAssistantMessage(entries), "Real summary content.");
    });

    it("surfaces errorMessage when last assistant ended with stopReason=error and no text", () => {
      // Reproduces the overload-exhaustion case: an earlier turn looked
      // normal, then the provider went 529 and auto-retry gave up. Without
      // the errorMessage fallback we'd return the stale earlier summary and
      // the orchestrator would believe the subagent completed.
      const earlierGood = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Investigating the bug..." }],
        },
      };
      const overloadError = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Anthropic 529 Overloaded after 3 retries",
        },
      };
      const entries = [earlierGood, overloadError] as any[];
      assert.equal(
        findLastAssistantMessage(entries),
        "Subagent error: Anthropic 529 Overloaded after 3 retries",
      );
    });

    it("prefers text content even when an error stopReason is set", () => {
      // If the model produced text before the error (rare but possible), we
      // prefer the actual content over the synthetic error fallback.
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is partial output." }],
          stopReason: "error",
          errorMessage: "stream interrupted",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), "Here is partial output.");
    });

    it("does not invent a summary for a stop=error message with no errorMessage", () => {
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), null);
    });
  });

  describe("appendBranchSummary", () => {
    it("appends valid branch_summary entry", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const id = appendBranchSummary(file, "user-001", "asst-001", "The plan was created.");

      assert.ok(id, "should return an id");
      assert.equal(typeof id, "string");

      // Read back and verify
      const lines = readFileSync(file, "utf8").trim().split("\n");
      assert.equal(lines.length, 4); // 3 original + 1 summary

      const summary = JSON.parse(lines[3]);
      assert.equal(summary.type, "branch_summary");
      assert.equal(summary.id, id);
      assert.equal(summary.parentId, "user-001");
      assert.equal(summary.fromId, "asst-001");
      assert.equal(summary.summary, "The plan was created.");
      assert.ok(summary.timestamp);
    });

    it("uses branchPointId as fromId fallback", () => {
      const file = createSessionFile(dir, [SESSION_HEADER]);
      appendBranchSummary(file, "branch-pt", null, "summary");

      const lines = readFileSync(file, "utf8").trim().split("\n");
      const summary = JSON.parse(lines[1]);
      assert.equal(summary.fromId, "branch-pt");
    });
  });

  describe("copySessionFile", () => {
    it("creates a copy with different path", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
      const copyDir = join(dir, "copies");
      mkdirSync(copyDir, { recursive: true });
      const copy = copySessionFile(file, copyDir);

      assert.notEqual(copy, file);
      assert.ok(copy.endsWith(".jsonl"));
      assert.equal(readFileSync(copy, "utf8"), readFileSync(file, "utf8"));
    });
  });

  describe("seedSubagentSessionFile", () => {
    it("creates a lineage-only child session with parent linkage and no copied turns", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "lineage-child.jsonl");

      seedSubagentSessionFile({
        mode: "lineage-only",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/child-cwd",
      });

      const lines = readFileSync(childFile, "utf8").trim().split("\n");
      assert.equal(lines.length, 1);

      const header = JSON.parse(lines[0]);
      assert.equal(header.type, "session");
      assert.equal(header.parentSession, parentFile);
      assert.equal(header.cwd, "/tmp/child-cwd");
    });

    it("creates a forked child session with copied context before the triggering user turn", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "fork-child.jsonl");

      seedSubagentSessionFile({
        mode: "fork",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/fork-child-cwd",
      });

      const entries = readFileSync(childFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].type, "session");
      assert.equal(entries[0].parentSession, parentFile);
      assert.equal(entries[0].cwd, "/tmp/fork-child-cwd");
      assert.equal(entries[1].type, "model_change");
      assert.equal(entries.some((entry) => entry.type === "session" && entry.parentSession !== parentFile), false);
      assert.equal(entries.some((entry) => entry.type === "message"), false);
    });
  });

  describe("mergeNewEntries", () => {
    it("appends new entries from source to target", () => {
      // Source starts with same base (2 entries), then has 1 new entry
      const sourceFile = join(dir, "merge-source.jsonl");
      const targetFile = join(dir, "merge-target.jsonl");
      writeFileSync(
        sourceFile,
        [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      writeFileSync(
        targetFile,
        [SESSION_HEADER, USER_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      // Merge entries after line 2 (the shared base)
      const merged = mergeNewEntries(sourceFile, targetFile, 2);
      assert.equal(merged.length, 1);
      assert.equal(merged[0].id, "asst-001");

      // Target should now have 3 entries
      const targetLines = readFileSync(targetFile, "utf8").trim().split("\n");
      assert.equal(targetLines.length, 3);
    });
  });
});

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
    });
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
      });
    });
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, "activity telemetry missing");
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, "activity telemetry missing");
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, "activity telemetry missing");

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatStatusLine(longName, classifyStatus(stalledState, 240_000));
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("renders finishing directly without a stalled transition or wake line", () => {
    const finishing = forceStatusFinishing(createStatusState({ source: "pi", startTimeMs: 0 }), 5_000);
    const advanced = advanceStatusState(finishing, 7_000);
    const line = formatStatusLine("Worker", advanced.snapshot);
    const aggregate = formatStatusAggregate([line], 4);

    assert.equal(advanced.snapshot.kind, "finishing");
    assert.equal(advanced.transition, null);
    assert.equal(line, "Worker running 7s, finishing.");
    assert.equal(aggregate, "Subagent status:\n• Worker running 7s, finishing.");
    assert.equal((subagentsModule as any).__test__.formatWidgetRightLabel(advanced.snapshot), " finishing 7s ");
    assert.doesNotMatch(line, /stalled/);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const waitingState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "present", updatedAt: 180_000, sequence: 1, phase: "waiting", waitingSince: 180_000 },
      180_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const waitingLine = formatStatusLine("Worker", classifyStatus(waitingState, 300_000));
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [waitingLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(waitingLine, "Worker running 5m, waiting 2m.");
    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [waitingLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent discovery", () => {
  const testApi = (subagentsModule as any).__test__;

  it("parses and resolves a golden visible launch through production seams", () => {
    const parsed = testApi.parseVisibleAgentDefinition(
      "/tmp/fallback-worker.md",
      `---\nmodel: github-copilot/gpt-5.6-sol\nthinking: high\ntools: read, bash\nskills: tdd, commit\ncwd: workers/core\nauto-exit: true\nsession-mode: lineage-only\n---\n\nYou are the worker.`,
    );
    assert.ok(parsed);
    assert.equal(parsed.name, "fallback-worker");
    assert.equal(parsed.autoExit, true);
    assert.equal(parsed.sessionMode, "lineage-only");

    const intent = testApi.resolveVisibleLaunchIntent(
      { name: "Worker", task: "Implement it", model: " ", tools: "", skills: " review " },
      parsed,
      "/caller",
    );
    assert.deepEqual(intent.effective, {
      model: "github-copilot/gpt-5.6-sol",
      thinking: "high",
      tools: ["read", "bash"],
      skills: ["review"],
      systemPrompt: { text: "You are the worker." },
    });
    assert.equal(intent.cwd, "workers/core");
    assert.deepEqual(testApi.resolveVisibleIdentityRouting(intent), {
      identity: "You are the worker.",
      roleBlock: "\n\nYou are the worker.",
      cliFlag: null,
    });
    assert.deepEqual(testApi.resolveVisibleIdentityRouting(intent), {
      identity: "You are the worker.",
      roleBlock: "\n\nYou are the worker.",
      cliFlag: null,
    });
  });

  it("preserves an explicit cwd equal to process cwd against a different caller cwd", () => {
    const parsed = testApi.parseVisibleAgentDefinition(
      "/tmp/local.md",
      `---\ncwd: ${process.cwd()}\n---\n`,
    );
    assert.equal(
      testApi.resolveSubagentPaths({ name: "Worker", task: "work" }, parsed, "/different-caller").effectiveCwd,
      process.cwd(),
    );
  });

  it("rejects foreign cli metadata rather than adapting it into Pi", () => {
    const parsed = testApi.parseVisibleAgentDefinition(
      "/tmp/reviewer.md", "---\nname: reviewer\ncli: claude\n---\nRead only.",
    );
    assert.throws(() => testApi.resolveVisibleLaunchIntent({ name: "Review", task: "inspect" }, parsed, "/tmp"), /cli/i);
  });

  it("keeps the configured agent directory when the target cwd matches the caller", async () => {
    await withIsolatedAgentEnv(async ({ projectDir, globalDir }) => {
      mkdirSync(join(projectDir, ".pi", "agent"), { recursive: true });

      assert.equal(
        testApi.resolveSubagentPaths(
          { name: "Scout", task: "inspect", cwd: projectDir },
          null,
          projectDir,
        ).effectiveAgentDir,
        globalDir,
      );
    });
  });

  it("keeps the configured agent directory when cwd is a symlink to the caller", async () => {
    await withIsolatedAgentEnv(async ({ projectDir, globalDir }) => {
      mkdirSync(join(projectDir, ".pi", "agent"), { recursive: true });
      const aliasedProjectDir = join(dirname(projectDir), "project-link");
      symlinkSync(projectDir, aliasedProjectDir, "dir");

      assert.equal(
        testApi.resolveSubagentPaths(
          { name: "Scout", task: "inspect", cwd: aliasedProjectDir },
          null,
          projectDir,
        ).effectiveAgentDir,
        globalDir,
      );
    });
  });

  it("uses an isolated agent directory when the target cwd changes projects", async () => {
    await withIsolatedAgentEnv(async ({ projectDir, globalDir }) => {
      const localAgentDir = join(projectDir, ".pi", "agent");
      mkdirSync(localAgentDir, { recursive: true });

      assert.equal(
        testApi.resolveSubagentPaths(
          { name: "Scout", task: "inspect", cwd: projectDir },
          null,
          globalDir,
        ).effectiveAgentDir,
        localAgentDir,
      );
    });
  });

  it("loads session-mode from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "lineage-mode-test-agent",
        [
          "name: lineage-mode-test-agent",
          "model: anthropic/test-lineage",
          "session-mode: lineage-only",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("lineage-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, "lineage-only");
    });
  });

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = testApi.loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = testApi.loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: false }),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, {}),
      true,
    );
    // Bare spawn with no agent defs (e.g. /iterate fork) is interactive by default.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, null),
      true,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { autoExit: true, interactive: true },
      ),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { interactive: false },
      ),
      false,
    );
  });

  it("resolveEffectiveInteractive honors the explicit tool parameter over all else", () => {
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: false },
        { autoExit: false, interactive: true },
      ),
      false,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: true },
        { autoExit: true, interactive: false },
      ),
      true,
    );
  });

  it("bundled scout/worker/reviewer agents resolve as non-interactive; planner resolves as interactive", () => {
    for (const name of ["scout", "worker", "reviewer"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        testApi.resolveEffectiveInteractive({ name, task: "" }, defs),
        false,
        `${name} should resolve as non-interactive (autonomous)`,
      );
    }

    const planner = testApi.loadAgentDefaults("planner");
    assert.ok(planner, "expected bundled planner to be discoverable");
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "planner", task: "" }, planner),
      true,
      "planner should resolve as interactive (no auto-exit)",
    );
  });

  it("ignores invalid session-mode values", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: sideways",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("resolves session mode with fork override precedence", () => {
    assert.equal(testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, null), "standalone");
    assert.equal(
      testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      "lineage-only",
    );
    assert.equal(
      testApi.resolveEffectiveSessionMode(
        { name: "A", task: "T", fork: true },
        { sessionMode: "lineage-only" },
      ),
      "fork",
    );
  });

  it("resolves launch behavior for standalone, lineage-only, and fork modes", () => {
    assert.deepEqual(testApi.resolveLaunchBehavior({ name: "A", task: "T" }, null), {
      sessionMode: "standalone",
      seededSessionMode: null,
      inheritsConversationContext: false,
      taskDelivery: "artifact",
    });
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      {
        sessionMode: "lineage-only",
        seededSessionMode: "lineage-only",
        inheritsConversationContext: false,
        taskDelivery: "artifact",
      },
    );
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "fork" }),
      {
        sessionMode: "fork",
        seededSessionMode: "fork",
        inheritsConversationContext: true,
        taskDelivery: "direct",
      },
    );
    assert.deepEqual(
      testApi.resolveLaunchBehavior(
        { name: "A", task: "T", fork: true },
        { sessionMode: "lineage-only" },
      ),
      {
        sessionMode: "fork",
        seededSessionMode: "fork",
        inheritsConversationContext: true,
        taskDelivery: "direct",
      },
    );
  });

  function parseDefaults(frontmatter: string) {
    return testApi.parseVisibleAgentDefinition(
      "/tmp/researcher.md",
      `---\nname: researcher\n${frontmatter}\n---\n`,
    );
  }

  for (const [label, model] of [
    ["omitted", undefined],
    ["empty", ""],
    ["whitespace-only", " \t\n "],
  ] as const) {
    it(`inherits the agent model when the model override is ${label}`, () => {
      const intent = testApi.resolveVisibleLaunchIntent(
        { name: "Researcher", task: "T", model },
        parseDefaults("model: github-copilot/gpt-5.6-terra"),
        "/caller",
      );
      assert.equal(intent.effective.model, "github-copilot/gpt-5.6-terra");
    });
  }

  it("uses a nonblank explicit model instead of the agent model", () => {
    const intent = testApi.resolveVisibleLaunchIntent(
      { name: "Researcher", task: "T", model: " github-copilot/gpt-5.4 " },
      parseDefaults("model: github-copilot/gpt-5.6-terra"),
      "/caller",
    );
    assert.equal(intent.effective.model, "github-copilot/gpt-5.4");
  });

  it("emits no model argument when neither spawn nor agent configures one", () => {
    const intent = testApi.resolveVisibleLaunchIntent(
      { name: "Researcher", task: "T" },
      parseDefaults("description: no model"),
      "/caller",
    );
    assert.equal(intent.effective.model, undefined);
    assert.deepEqual(testApi.buildPiModelArgs(intent.effective.model, undefined), []);
  });

  it("appends inherited thinking to the inherited model argument", () => {
    const agent = parseDefaults("model: github-copilot/gpt-5.6-terra\nthinking: high");
    const intent = testApi.resolveVisibleLaunchIntent(
      { name: "Researcher", task: "verify model inheritance", model: "" },
      agent,
      "/caller",
    );
    assert.deepEqual(
      testApi.buildPiModelArgs(intent.effective.model, intent.effective.thinking),
      ["--model", "'github-copilot/gpt-5.6-terra:high'"],
    );
  });

  it("treats blank tools, skills, and cwd overrides as absent", () => {
    const intent = testApi.resolveVisibleLaunchIntent(
      { name: "Researcher", task: "T", tools: "", skills: " \t", cwd: "\n" },
      parseDefaults("tools: read,bash\nskills: researcher\ncwd: agents/researcher"),
      "/caller",
    );
    assert.deepEqual(
      { tools: intent.effective.tools, skills: intent.effective.skills, cwd: intent.cwd },
      { tools: ["read", "bash"], skills: ["researcher"], cwd: "agents/researcher" },
    );
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      testApi.buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,caller_ping,subagent_done",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(testApi.buildSubagentToolAllowlist(undefined), null);
    assert.equal(testApi.buildSubagentToolAllowlist(""), null);
  });

  it("preserves ordered skill authority in the launch policy", () => {
    assert.deepEqual(testApi.createLaunchPolicySeed({
      agent: "worker",
      deniedTools: new Set(["subagent"]),
      cwd: "/work/project",
      agentDir: "/work/agent",
      systemPrompt: null,
      requestedSkills: ["review", "lint"],
    }), {
      version: 2,
      agent: "worker",
      deniedTools: ["subagent"],
      cwd: "/work/project",
      agentDir: "/work/agent",
      systemPrompt: null,
      requestedSkills: ["review", "lint"],
    });
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.definition.systemPrompt?.text, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("does not fall back when a selected project definition is malformed", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(globalAgentsDir, "invalid-thinking-agent", "name: invalid-thinking-agent\nthinking: high");
      writeAgentFile(projectAgentsDir, "invalid-thinking-agent", "name: invalid-thinking-agent\nthinking: enormous");

      assert.throws(
        () => testApi.loadAgentDefaults("invalid-thinking-agent"),
        /invalid-thinking-agent\.md:.*Invalid thinking level 'enormous'/,
      );
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.definition.systemPrompt?.text, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});
describe("owned Rex child lifecycle", () => {
  let dir: string;
  let rex: ReturnType<typeof fakeRexControl>;
  before(() => { dir = createTestDir(); rex = fakeRexControl(dir); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  function makeRunning(overrides: Record<string, unknown> = {}) {
    const startTime = Date.now();
    const id = String(overrides.id ?? "child-1");
    const surface = `block:${id}`;
    return {
      id,
      name: "Worker",
      task: "do work",
      surface,
      rexHost: rex.host(surface),
      rexProcess: { block: surface, wrapperStartFile: join(dir, `${id}.wrapper-start.json`) },
      startTime,
      sessionFile: "/tmp/child-1.jsonl",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
      ...overrides,
    };
  }

  it("releases parallel children independently and at most once", () => {
    const testApi = (subagentsModule as any).__test__;
    for (const id of ["child-1", "child-2"]) testApi.registerRunningSubagent(makeRunning({ id }));
    assert.equal(testApi.releaseRunningSubagent("child-1"), true);
    assert.equal(testApi.releaseRunningSubagent("child-1"), false);
    assert.equal(testApi.runningSubagents.has("child-2"), true);
    assert.equal(testApi.releaseRunningSubagent("child-2"), true);
  });

  it("releases ownership only after correlated Pi process completion", async () => {
    const dir = createTestDir();
    const runtime = createMockExtensionApi();
    (subagentsModule as any).default(runtime.api);
    const testApi = (subagentsModule as any).__test__;
    const paths = buildVisibleCompletionPaths(dir, "pi-done");
    const sessionFile = join(dir, "child.jsonl");
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`);
    const recorder = createChildCompletionRecorder({ runId: "pi-done", childPid: process.pid, sessionFile, snapshotFile: paths.childSnapshot });
    recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done" });
    recorder.record({ kind: "agent-settled" });
    const running = makeRunning({ id: "pi-done", runId: "pi-done", sessionFile, piSessionRef: sessionFile, transcriptStartLine: 0,
      childSnapshotFile: paths.childSnapshot, wrapperExitFile: paths.wrapperExit, completionState: createVisibleCompletionState("pi-done") });
    const closes = () => rex.commands().filter(cmd => cmd[0] === "block" && cmd.at(-1) === running.surface).length;
    try {
      testApi.registerRunningSubagent(running);
      const watcher = testApi.watchSubagent(running, new AbortController().signal, { visibleInterval: 1 });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(closes(), 0, "assistant completion is not process exit");
      assert.equal(testApi.runningSubagents.has("pi-done"), true);
      writeFileSync(paths.wrapperExit, JSON.stringify({ version: 1, runId: "pi-done", sourceId: "wrapper:pi-done", sequence: 1, observedAt: new Date().toISOString(), exit: { kind: "shell", shellStatus: 0 } }));
      const result = await watcher;
      assert.equal(result.exitCode, 0);
      assert.equal(result.summary, "done");
      assert.equal(closes(), 1);
      assert.equal(testApi.runningSubagents.has("pi-done"), false);
    } finally {
      testApi.releaseRunningSubagent("pi-done");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records termination before pane close and reports a racing shell-zero exit as terminated", async () => {
    const dir = createTestDir();
    const runtime = createMockExtensionApi();
    (subagentsModule as any).default(runtime.api);
    runtime.registeredHandlers.get("session_start")![0]({}, { ui: {}, hasUI: false, sessionManager: { getBranch: () => [], getSessionId: () => 'fixture' } });
    const testApi = (subagentsModule as any).__test__;
    const paths = buildVisibleCompletionPaths(dir, "race");
    const sessionFile = join(dir, "race.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial assistant result" }] } })}\n`,
    );
    const recorder = createChildCompletionRecorder({ runId: "race", childPid: process.pid, sessionFile, snapshotFile: paths.childSnapshot });
    recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done" });
    recorder.record({ kind: "agent-settled" });
    mkdirSync(dirname(paths.wrapperExit), { recursive: true });
    const running = makeRunning({ id: "race", runId: "race", sessionFile, piSessionRef: sessionFile, transcriptStartLine: 0,
      childSnapshotFile: paths.childSnapshot, wrapperExitFile: paths.wrapperExit, completionState: createVisibleCompletionState("race") });
    testApi.registerRunningSubagent(running);
    const watcher = testApi.watchSubagent(running, new AbortController().signal, { visibleInterval: 1 });
    const termination = testApi.handleSubagentTerminate({ id: "race" });
    assert.equal(running.completionState.core.control.status, "terminate-requested");
    writeFileSync(paths.wrapperExit, JSON.stringify({ version: 1, runId: "race", sourceId: "wrapper:race", sequence: 1, observedAt: new Date().toISOString(), exit: { kind: "shell", shellStatus: 0 } }));
    const result = await watcher;
    assert.equal(result.exitCode, 1);
    assert.equal(result.error, "terminated");
    assert.match(result.summary, /terminated by parent/);
    assert.match(result.summary, /Partial output:\npartial assistant result/);
    const presentation = testApi.resolveResultPresentation(
      { ...result, errorMessage: "Operation aborted" },
      "Worker",
    );
    assert.match(presentation, /terminated by parent request/);
    assert.match(presentation, /Partial output:\npartial assistant result/);
    assert.match(presentation, /Diagnostic: Operation aborted/);
    assert.doesNotMatch(presentation, /provider\/agent error|auto-retry exhausted/);
    assert.equal(testApi.runningSubagents.has("race"), false);
    await termination;
    assert.equal(rex.commands().filter(cmd => cmd[0] === "block" && cmd.at(-1) === running.surface).length, 1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("closes on explicit parent cancellation without fabricating exit", async () => {
    const dir = createTestDir();
    const runtime = createMockExtensionApi();
    (subagentsModule as any).default(runtime.api);
    runtime.registeredHandlers.get("session_start")![0]({}, { ui: {}, hasUI: false, sessionManager: { getBranch: () => [], getSessionId: () => 'fixture' } });
    const testApi = (subagentsModule as any).__test__;
    const paths = buildVisibleCompletionPaths(dir, "cancel");
    const sessionFile = join(dir, "cancel.jsonl");
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session" })}\n`);
    const completionState = createVisibleCompletionState("cancel");
    const controller = new AbortController();
    const running = makeRunning({ id: "cancel", runId: "cancel", sessionFile, transcriptStartLine: 0,
      childSnapshotFile: paths.childSnapshot, wrapperExitFile: paths.wrapperExit, completionState, abortController: controller });
    testApi.registerRunningSubagent(running);
    const watcher = testApi.watchSubagent(running, controller.signal, { visibleInterval: 1 });
    controller.abort("session_shutdown:reload");
    const result = await watcher;
    assert.ok(rex.commands().some(cmd => cmd[0] === "block" && cmd.at(-1) === running.surface));
    assert.equal(result.error, "cancelled");
    const presentation = testApi.resolveResultPresentation(
      { ...result, errorMessage: "Operation aborted" },
      "Worker",
    );
    assert.match(presentation, /cancelled by parent session/);
    assert.match(presentation, /Diagnostic: Operation aborted/);
    assert.doesNotMatch(presentation, /provider\/agent error|auto-retry exhausted/);
    assert.equal(completionState.core.process.status, "not-started");
    assert.equal(testApi.runningSubagents.has("cancel"), true, "close alone does not prove process exit");
    testApi.releaseRunningSubagent("cancel");
    rmSync(dir, { recursive: true, force: true });
  });

  it("surfaces fresh output-read failures through the production parent summary", async () => {
    const runtime = createMockExtensionApi();
    (subagentsModule as any).default(runtime.api);
    runtime.registeredHandlers.get("session_start")![0]({}, { ui: {}, hasUI: false, sessionManager: { getBranch: () => [], getSessionId: () => 'fixture' } });
    const testApi = (subagentsModule as any).__test__;
    for (const variant of ["missing", "malformed"]) {
      const dir = createTestDir();
      const id = `output-read-${variant}`;
      const paths = buildVisibleCompletionPaths(dir, id);
      const sessionFile = join(dir, "synthetic.jsonl");
      if (variant === "malformed") writeFileSync(sessionFile, "SYNTHETIC_PRIVATE_MARKER");
      const recorder = createChildCompletionRecorder({ runId: id, childPid: process.pid, sessionFile, snapshotFile: paths.childSnapshot });
      recorder.record({ kind: "completion-requested", reason: "auto-exit" }, { kind: "done" });
      recorder.record({ kind: "agent-settled" });
      writeFileSync(paths.wrapperExit, JSON.stringify({ version: 1, runId: id, sourceId: `wrapper:${id}`, sequence: 1,
        observedAt: new Date().toISOString(), exit: { kind: "shell", shellStatus: 0 } }));
      const running = makeRunning({ id, runId: id, sessionFile, piSessionRef: sessionFile, transcriptStartLine: 0,
        childSnapshotFile: paths.childSnapshot, wrapperExitFile: paths.wrapperExit, completionState: createVisibleCompletionState(id) });
      testApi.registerRunningSubagent(running);
      try {
        const result = await testApi.watchSubagent(running, new AbortController().signal, { visibleInterval: 1 });
        assert.equal(result.summary, "Subagent error: Subagent transcript could not be read or parsed; findings are unavailable.");
        assert.equal(result.errorMessage, "Subagent transcript could not be read or parsed; findings are unavailable.");
        assert.equal(result.exitCode, 0);
        assert.equal(result.sessionFile, sessionFile);
        assert.doesNotMatch(result.summary, /SYNTHETIC_PRIVATE_MARKER|exited without new output/);
        assert.ok(rex.commands().some(cmd => cmd[0] === "block" && cmd.at(-1) === running.surface));
        assert.equal(testApi.runningSubagents.has(id), false);
      } finally {
        testApi.releaseRunningSubagent(id);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("maps agent errors and termination to failure even with shell status zero", () => {
    const testApi = (subagentsModule as any).__test__;
    const base = { runId: "r", output: "", taskOutcome: "unknown", settled: true, processExit: { kind: "shell", shellStatus: 0 } };
    assert.equal(testApi.completionExitCode({ ...base, execution: "agent-error" }), 1);
    assert.equal(testApi.completionExitCode({ ...base, execution: "terminated" }), 1);
    assert.equal(testApi.completionExitCode({ ...base, execution: "normal-exit" }), 0);
  });

  it("emits nothing when a subagent request is rejected before launch", async () => {
    const runtime = createMockExtensionApi();
    const previousDenyTools = process.env.PI_DENY_TOOLS;
    const previousAgent = process.env.PI_SUBAGENT_AGENT;
    delete process.env.PI_DENY_TOOLS;
    process.env.PI_SUBAGENT_AGENT = "worker";
    try {
      (subagentsModule as any).default(runtime.api);
      const tool = runtime.registeredTools.find((candidate) => candidate.name === "subagent");
      const result = await tool.execute("call-1", {
        name: "Worker",
        task: "nested work",
        agent: "worker",
      });
      assert.equal(result.details.error, "self-spawn blocked");
      assert.equal((subagentsModule as any).__test__.runningSubagents.size, 0);
    } finally {
      restoreEnvVar("PI_DENY_TOOLS", previousDenyTools);
      restoreEnvVar("PI_SUBAGENT_AGENT", previousAgent);
    }
  });
});

describe("subagent watcher lifecycle", () => {
  it("uses child transcript writes as progress when activity telemetry is missing", () => {
    withTempDir((dir) => {
      const sessionFile = join(dir, "child.jsonl");
      writeFileSync(sessionFile, '{"type":"session"}\n');
      const running = {
        id: "child-1",
        name: "Worker",
        task: "",
        surface: "pane-1",
        startTime: 0,
        sessionFile,
        activityFile: join(dir, "missing-activity.json"),
        interactive: false,
        statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      };
      const testApi = (subagentsModule as any).__test__;

      testApi.observeRunningSubagent(running, 61_000);
      let snapshot = classifyStatus(running.statusState, 61_000);
      assert.equal(snapshot.kind, "active");
      assert.equal(snapshot.activityLabel, "session transcript");

      testApi.observeRunningSubagent(running, 62_000);
      snapshot = classifyStatus(running.statusState, 62_000);
      assert.equal(snapshot.kind, "active");
      assert.equal(snapshot.statusLabel, "activity telemetry missing");

      snapshot = classifyStatus(running.statusState, 122_001);
      assert.equal(snapshot.kind, "stalled");
      assert.equal(snapshot.statusLabel, "activity telemetry missing");
    });
  });

});

describe("subagent-done.ts", () => {
  describe("shouldMarkUserTookOver", () => {
    it("ignores the initial injected task before the first agent run", () => {
      assert.equal(shouldMarkUserTookOver(false), false);
    });

    it("treats later input as manual takeover", () => {
      assert.equal(shouldMarkUserTookOver(true), true);
    });
  });

  describe("shouldAutoExitOnAgentSettled", () => {
    it("auto-exits after normal completion when there was no takeover", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentSettled(false, messages), true);
    });

    it("stays open after user takeover", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentSettled(true, messages), false);
    });

    it("stays open after Escape aborts the run", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(shouldAutoExitOnAgentSettled(false, messages), false);
    });

    it("still exits when the latest turn ended with stopReason=error", () => {
      // Auto-exit subagents must shut down on retry-exhaustion errors so the
      // parent is woken. The typed completion payload carries the failure
      // detail; staying open would strand the worker.
      const messages = [{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded" }];
      assert.equal(shouldAutoExitOnAgentSettled(false, messages), true);
    });
  });

  describe("findLatestAssistantError", () => {
    it("returns the error info from a stopReason=error message", () => {
      const messages = [
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", content: [] },
        { role: "assistant", stopReason: "error", errorMessage: "Anthropic 529 Overloaded" },
      ];
      assert.deepEqual(findLatestAssistantError(messages), {
        errorMessage: "Anthropic 529 Overloaded",
        stopReason: "error",
      });
    });

    it("returns null when the latest assistant turn completed normally", () => {
      const messages = [
        { role: "assistant", stopReason: "error", errorMessage: "old failure" },
        { role: "user", content: [] },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      ];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("returns null when the latest assistant turn was aborted by the user", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("falls back to a placeholder when stopReason=error has no errorMessage field", () => {
      const messages = [{ role: "assistant", stopReason: "error" }];
      const info = findLatestAssistantError(messages);
      assert.ok(info);
      assert.equal(info!.stopReason, "error");
      assert.match(info!.errorMessage, /stopReason=error/);
    });

    it("returns null when messages is undefined or empty", () => {
      assert.equal(findLatestAssistantError(undefined), null);
      assert.equal(findLatestAssistantError([]), null);
    });
  });
});

describe("commands", () => {
  it("/iterate always emits a full-context fork tool call", () => {
    const { api, registeredCommands, sentUserMessages } = createMockExtensionApi();

    (subagentsModule as any).default(api);

    const iterate = registeredCommands.find((command) => command.name === "iterate");
    assert.ok(iterate, "expected /iterate to be registered");

    iterate.handler("Fix the bug", {});

    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /fork: true/);
    assert.match(sentUserMessages[0], /name: "Iterate"/);
  });
});

describe("tool registration", () => {
  it("defaults resumed subagents to auto-exit and non-interactive tracking", () => {
    const testApi = (subagentsModule as any).__test__;

    assert.deepEqual(testApi.resolveResumeLaunchBehavior({}), {
      autoExit: true,
      interactive: false,
    });
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: false }), {
      autoExit: false,
      interactive: true,
    });
  });

  it("expands spawning false to deny subagent interruption", () => {
    const testApi = (subagentsModule as any).__test__;
    const denied = testApi.resolveDenyTools({ spawning: false });

    assert.equal(denied.has("subagent"), true);
    assert.equal(denied.has("subagent_interrupt"), true);
    assert.equal(denied.has("subagent_terminate"), true);
    assert.equal(denied.has("subagent_resume"), true);
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    const savedDenyTools = process.env.PI_DENY_TOOLS;
    delete process.env.PI_DENY_TOOLS;
    (subagentsModule as any).default(api);
    restoreEnvVar("PI_DENY_TOOLS", savedDenyTools);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_resume with an autoExit override", () => {
    const { api, registeredTools } = createMockExtensionApi();
    const savedDenyTools = process.env.PI_DENY_TOOLS;
    delete process.env.PI_DENY_TOOLS;
    (subagentsModule as any).default(api);
    restoreEnvVar("PI_DENY_TOOLS", savedDenyTools);

    const resumeTool = registeredTools.find((tool) => tool.name === "subagent_resume");
    assert.ok(resumeTool, "expected subagent_resume tool to be registered");

    const autoExitSchema = resumeTool.parameters.properties.autoExit;
    assert.equal(autoExitSchema.type, "boolean");
    assert.match(autoExitSchema.description, /Defaults to true/);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      createdAt: 1_000,
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("bounds opaque tool call observations without changing provider ids", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-opaque");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-opaque",
        activityFile,
        now: () => 2_000,
      });
      const event = { toolCallId: "x".repeat(512) };

      recorder.sessionStart();
      recorder.toolExecutionStart(event.toolCallId, "bash");
      let read = readSubagentActivityFile(activityFile, "child-opaque");
      assert.ok(read.ok);
      assert.equal(
        read.activity.toolCallId,
        "sha256:64164443bb63e338ef1cfdb12a57117cd1212270cc935a798f6e8a665cdf4659",
      );
      assert.equal(event.toolCallId, "x".repeat(512));

      recorder.toolExecutionUpdate(event.toolCallId, "bash");
      read = readSubagentActivityFile(activityFile, "child-opaque");
      assert.ok(read.ok);
      assert.equal(
        read.activity.toolCallId,
        "sha256:64164443bb63e338ef1cfdb12a57117cd1212270cc935a798f6e8a665cdf4659",
      );

      recorder.toolExecutionEnd("short-id", "bash");
      read = readSubagentActivityFile(activityFile, "child-opaque");
      assert.ok(read.ok);
      assert.equal(read.activity.toolCallId, "short-id");
    });
  });

  it("keeps watchdog activity healthy for provider-expanded tool call ids", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-watchdog");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-watchdog",
        activityFile,
        now: () => 2_000,
      });
      recorder.sessionStart();
      recorder.toolExecutionStart("x".repeat(512), "bash");

      const running = {
        id: "child-watchdog",
        name: "Worker",
        task: "",
        surface: "pane-1",
        startTime: 1_000,
        sessionFile: join(dir, "child.jsonl"),
        activityFile,
        interactive: false,
        statusState: createStatusState({ source: "pi", startTimeMs: 1_000 }),
      };
      const testApi = (subagentsModule as any).__test__;
      testApi.observeRunningSubagent(running, 2_000);

      assert.deepEqual(running.activityRead, { ok: true });
      const snapshot = classifyStatus(running.statusState, 2_000);
      assert.equal(snapshot.kind, "active");
      assert.equal(snapshot.activityLabel, "bash");
    });
  });

  it("digests non-display-safe opaque tool call ids", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-control");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-control",
        activityFile,
        now: () => 2_000,
      });

      recorder.sessionStart();
      recorder.toolCall("provider\nexpanded", "bash");
      let read = readSubagentActivityFile(activityFile, "child-control");
      assert.ok(read.ok);
      assert.equal(
        read.activity.toolCallId,
        "sha256:ec443626959aa8ee6bbdcb4a473fadb0affae73f00798907558c564dea6b9460",
      );

      recorder.toolCall("provider\u009b31mspoofed", "bash");
      read = readSubagentActivityFile(activityFile, "child-control");
      assert.ok(read.ok);
      assert.equal(
        read.activity.toolCallId,
        "sha256:10c960bf9d274615f0aca4efbfc4767d9e9cacc69a0b594ef36ec3688be55090",
      );
    });
  });

  it("records directly owned child counts for termination safety", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-owned");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-owned",
        activityFile,
        now: () => 2_000,
      });

      recorder.sessionStart();
      recorder.directChildCount(2);
      const read = readSubagentActivityFile(activityFile, "child-owned");
      assert.ok(read.ok);
      assert.equal(read.activity.latestEvent, "owned_subagents_changed");
      assert.equal(read.activity.directChildCount, 2);
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.subagentDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
        { toolCallId: "x".repeat(201) },
        { toolCallId: "provider\u001b[31mspoofed" },
        { toolCallId: "provider\u009b31mspoofed" },
        { directChildCount: -1 },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart(1);
      currentNow = 2_000;
      recorder.toolExecutionStart("tool-1", "bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("tool-1", "bash");
      currentNow = 4_000;
      recorder.toolResult("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate("delta");
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subagent interruption", () => {
  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "Worker",
      task: "",
      surface: "pane-1",
      startTime: 0,
      sessionFile: "worker.jsonl",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      ...overrides,
    };
  }

  it("registers subagent_interrupt in the main session extension", () => {
    const { api, registeredTools } = createMockExtensionApi();
    const savedDenyTools = process.env.PI_DENY_TOOLS;
    delete process.env.PI_DENY_TOOLS;
    (subagentsModule as any).default(api);
    restoreEnvVar("PI_DENY_TOOLS", savedDenyTools);

    assert.equal(registeredTools.some((tool) => tool.name === "subagent_interrupt"), true);
    assert.equal(registeredTools.some((tool) => tool.name === "subagent_terminate"), true);
  });

  it("resolves interrupt targets by exact id and reports name ambiguity", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byId = testApi.resolveInterruptTarget({ id: "c3", name: "Worker" });
      assert.equal(byId.running.id, "c3");

      const ambiguous = testApi.resolveInterruptTarget({ name: "Worker" });
      assert.match(ambiguous.error, /Ambiguous subagent name/);
    } finally {
      runningMap.clear();
    }
  });

  it("targets only the owned Rex block, refreshes activity, and keeps Pi registered on Escape", async () => {
    const testApi = (subagentsModule as any).__test__;
    const dir = createTestDir();
    const rex = fakeRexControl(dir);
    const surface = "block:escape-fixture";
    const activityFile = getSubagentActivityFile(dir, "a1");
    mkdirSync(dirname(activityFile), { recursive: true });
    const now = Date.now();
    writeFileSync(activityFile, JSON.stringify({
      version: 1, runningChildId: "a1", createdAt: now, updatedAt: now, sequence: 7,
      latestEvent: "tool_execution_start", phase: "active", agentActive: true, turnActive: true,
      providerActive: false, toolActive: true, activeScope: "tool", activeSince: now, toolName: "bash",
    }));
    const controller = new AbortController();
    const running = makeRunning({ activityFile, surface, rexHost: rex.host(surface), abortController: controller });
    try {
      testApi.registerRunningSubagent(running);
      for (const interruptCount of [1, 2]) {
        const result = await testApi.handleSubagentInterrupt({ name: "Worker" });
        assert.equal(result.details.status, "interrupt_requested");
        assert.equal(result.details.interruptCount, interruptCount);
      }
      assert.deepEqual(rex.commands(), Array(2).fill(["send-key", "-s", "session:fixture", "-b", surface, "escape"]));
      const snapshot = classifyStatus(running.statusState, Date.now());
      assert.equal(snapshot.kind, "waiting");
      assert.equal(snapshot.activityLabel, "interrupted");
      assert.equal(running.statusState.localOverrideSequence, 7);
      assert.equal(controller.signal.aborted, false);
      assert.equal(testApi.runningSubagents.has(running.id), true);

      rex.fail("send-key -s");
      const priorStatus = running.statusState;
      const failed = await testApi.handleSubagentInterrupt({ id: running.id });
      assert.match(failed.details.error, /Rex Escape failed/);
      assert.equal(running.statusState, priorStatus);
      assert.equal(running.interruptCount, 2);
    } finally {
      testApi.releaseRunningSubagent(running.id);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to hard-terminate a spawning-capable child with live or unknown direct ownership", async () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    const dir = createTestDir();
    try {
      const activityFile = getSubagentActivityFile(dir, "known");
      mkdirSync(dirname(activityFile), { recursive: true });
      writeFileSync(activityFile, `${JSON.stringify({
        version: 1,
        runningChildId: "known",
        createdAt: 1,
        updatedAt: 2,
        sequence: 2,
        latestEvent: "owned_subagents_changed",
        phase: "waiting",
        agentActive: false,
        turnActive: false,
        providerActive: false,
        toolActive: false,
        directChildCount: 1,
      })}\n`);
      for (const [id, activityPath, expected] of [
        ["known", activityFile, /owns 1 running direct child/],
        ["unknown", undefined, /ownership is not yet known/],
      ] as const) {
        runningMap.set(id, makeRunning({ id, canSpawnDirectChildren: true, activityFile: activityPath }));
        const result = await testApi.handleSubagentTerminate({ id });
        assert.equal(result.details.error, "owned-subagents-active");
        assert.match(result.content[0].text, expected);
        assert.equal(runningMap.has(id), true);
        runningMap.delete(id);
      }

    } finally {
      runningMap.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains a Pi run for both confirmed block closure without exit and a failed close", async () => {
    const testApi = (subagentsModule as any).__test__;
    const dir = createTestDir();
    const rex = fakeRexControl(dir);
    const controller = new AbortController();
    try {
      for (const id of ["missing-exit", "failed-close"]) {
        const surface = `block:${id}`;
        const paths = buildVisibleCompletionPaths(dir, id);
        const running = makeRunning({ id, surface, rexHost: rex.host(surface), runId: id,
          completionState: createVisibleCompletionState(id), childSnapshotFile: paths.childSnapshot,
          wrapperExitFile: paths.wrapperExit, abortController: controller });
        if (id === "failed-close") rex.fail("block close");
        testApi.registerRunningSubagent(running);
        const result = await testApi.handleSubagentTerminate({ id });
        assert.ok(rex.commands().some(cmd => cmd[0] === "block" && cmd.at(-1) === surface));
        assert.equal(controller.signal.aborted, false);
        assert.equal(testApi.runningSubagents.has(id), true);
        if (id === "failed-close") assert.match(result.content[0].text, /Failed to terminate/);
        else assert.equal(result.details.status, "termination_requested_unconfirmed");
      }
    } finally {
      for (const id of ["missing-exit", "failed-close"]) testApi.releaseRunningSubagent(id);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects Claude-backed interrupt requests before delivery", async () => {
    const testApi = (subagentsModule as any).__test__;
    const running = makeRunning({ nativeJob: { nativeReference: { runner: "claude" } } });
    try {
      testApi.registerRunningSubagent(running);
      const result = await testApi.handleSubagentInterrupt({ id: running.id });
      assert.equal(result.details.error, "claude interrupt unsupported");
    } finally {
      testApi.releaseRunningSubagent(running.id);
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 130,
        elapsed: 61,
        summary: "Sub-agent exited with code 130",
        sessionFile: "/tmp/subagent.jsonl",
      },
      "Worker",
    );

    assert.match(presentation, /failed \(exit code 130\)/);
    assert.doesNotMatch(presentation, /interrupted/);
    assert.match(presentation, /Resume: pi --session/);
  });

  it("does not advertise resume when startup failed before creating the planned session", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 1,
        elapsed: 0,
        summary: "Subagent watcher error: aborted",
        sessionFile: "/tmp/planned.jsonl",
        sessionFileExists: false,
      },
      "Worker",
    );

    assert.match(presentation, /Planned session \(not created\): \/tmp\/planned\.jsonl/);
    assert.doesNotMatch(presentation, /Resume:/);
  });

  it("renders a clear provider/agent error when errorMessage is set", () => {
    // Previously, an overload retry-exhaustion produced exitCode 0 with a
    // stale summary — the orchestrator thought the subagent finished
    // quickly. With the error sidecar plumbed through, the presentation
    // must call out the failure, include the underlying error, and tell the
    // orchestrator how to recover.
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 1,
        elapsed: 14,
        summary: "ignored when errorMessage is present",
        sessionFile: "/tmp/subagent.jsonl",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
      "Worker",
    );

    assert.match(presentation, /Sub-agent "Worker" failed/);
    assert.match(presentation, /provider\/agent error/);
    assert.doesNotMatch(presentation, /auto-retry exhausted/);
    assert.match(presentation, /Error: Anthropic 529 Overloaded after 3 retries/);
    assert.match(presentation, /subagent_resume/);
    assert.match(presentation, /Resume: pi --session/);
    assert.doesNotMatch(presentation, /ignored when errorMessage is present/);
  });
});

describe("subagent result renderer", () => {
  const theme = {
    fg(_color: string, text: string) { return text; },
    bg(_color: string, text: string) { return text; },
    bold(text: string) { return text; },
  };

  it("renders control, provider, and normal results from the registered renderer", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const entry = registeredMessageRenderers.find((candidate) => candidate.name === "subagent_result");
    assert.ok(entry);
    const cases = [
      { details: { name: "Terminated", exitCode: 1, elapsed: 2, error: "terminated", errorMessage: "Operation aborted" }, summary: "Subagent terminated by parent request.\n\nPartial output:\npartial", header: /terminated/, body: /Partial output:\s+partial[\s\S]*Diagnostic: Operation aborted/ },
      { details: { name: "Cancelled", exitCode: 1, elapsed: 2, error: "cancelled", errorMessage: "Operation aborted" }, summary: "Subagent cancelled by parent session.", header: /cancelled/, body: /Diagnostic: Operation aborted/ },
      { details: { name: "Provider", exitCode: 1, elapsed: 2, errorMessage: "overloaded" }, summary: "unused", header: /failed \(provider\/agent error\)/, body: /Error: overloaded/ },
      { details: { name: "Normal", exitCode: 0, elapsed: 2 }, summary: "done", header: /completed/, body: /done/ },
    ];
    for (const testCase of cases) {
      const content = (subagentsModule as any).__test__.resolveResultPresentation(
        { ...testCase.details, summary: testCase.summary },
        testCase.details.name,
      );
      const output = entry.renderer({ content, details: testCase.details }, { expanded: true }, theme).render(120).join("\n");
      assert.match(output, testCase.header);
      assert.match(output, testCase.body);
      assert.equal((output.match(/failed \(provider\/agent error\)/g) ?? []).length, testCase.details.name === "Provider" ? 1 : 0);
      assert.doesNotMatch(output, /auto-retry exhausted/);
    }
  });

  it("projects the same control marker for initial and resumed delivery details", () => {
    const result = { exitCode: 1, elapsed: 3, summary: "stopped", error: "terminated" };
    const project = (subagentsModule as any).__test__.projectResultDetails;
    assert.equal(project(result, { name: "Initial", task: "task", agent: "worker", sessionFile: "/tmp/a" }).error, "terminated");
    assert.equal(project(result, { name: "Resumed", task: "resumed session", sessionFile: "/tmp/b" }).error, "terminated");
  });
});

describe("subagent status renderer", () => {
  function createTheme() {
    return {
      fg(_color: string, text: string) {
        return text;
      },
      bg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
  }

  it("renders only capped lines plus overflow", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const visibleLines = [
      "Worker running 5m, active (bash 2m).",
      "Scout running 3m, waiting 1m.",
      "Reviewer running 2m, active (streaming 30s).",
      "Planner running 4m, waiting 2m.",
    ];
    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: {
          lines: visibleLines,
          overflow: 2,
        },
      },
      { expanded: true },
      createTheme(),
    );
    const output = rendered.render(80).join("\n");

    assert.match(output, /Subagent status/);
    for (const line of visibleLines) {
      assert.match(output, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(output, /\+2 more running\./);
  });

  it("stays within narrow widths", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: { lines: ["Worker running 5m, active (bash 2m)."], overflow: 0 },
      },
      { expanded: true },
      createTheme(),
    );

    for (const width of [4, 5, 6]) {
      for (const line of rendered.render(width)) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagents widget rendering", () => {
  it("keeps every rendered line within a very narrow width", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime: 1_000_000 - 13_000,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 13_000 }),
        },
        {
          id: "a2",
          name: "B",
          task: "",
          surface: "s2",
          startTime: 1_000_000 - 21_000,
          sessionFile: "sess2",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 21_000 }),
        },
        {
          id: "a3",
          name: "C",
          task: "",
          surface: "s3",
          startTime: 1_000_000 - 27_000,
          sessionFile: "sess3",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 27_000 }),
        },
      ], 16);

      assert.deepEqual(
        lines.map((line: string) => visibleWidth(line)),
        [16, 16, 16, 16, 16],
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.borderLine, "function");

    const line = testApi.borderLine(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
        },
      ], width);

      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});
