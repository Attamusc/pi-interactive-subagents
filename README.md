# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono) — spawn, orchestrate, and manage sub-agent sessions in Rex panes. **Fully non-blocking** — the main agent keeps working while subagents run in the background.

https://github.com/user-attachments/assets/30adb156-cfb4-4c47-84ca-dd4aa80cba9f

## How It Works

Call `subagent()` and it **returns immediately**. The sub-agent runs in its own terminal pane. A live widget above the input shows all running agents with their current state — `starting`, `active`, `waiting`, `finishing`, `stalled`, or `running`. When a sub-agent finishes, its result is **steered back** into the main session as an async notification — triggering a new turn so the agent can process it.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  Scout: Auth (scout)        active · bash 7m │
│ 00:45  Scout: DB (scout)                waiting 2m │
╰────────────────────────────────────────────────────╯
```

For parallel execution, just call `subagent` multiple times — they all run concurrently:

```typescript
subagent({ name: "Scout: Auth", agent: "scout", task: "Analyze auth module" });
subagent({ name: "Scout: DB", agent: "scout", task: "Map database schema" });
// Both return immediately, results steer back independently
```

## Install

```bash
pi install git:github.com/HazAT/pi-interactive-subagents
```

Start `pi` inside a local Rex terminal for Pi and native jobs. See [Rex backend](#rex-backend) for placement and [Requirements](#requirements) for the supported environment.

**Migrating:** Rex is the only terminal backend. Remove `PI_SUBAGENT_MUX` from your configuration; Herdr (including Herdr Core), cmux, tmux, zellij, and WezTerm backends have been removed. Core-only Copilot, broader enforced Claude profiles, and managed native resume are retired. ACP is a separate opt-in, not a fallback for retired routes.

## What's Included

### Extensions

**Subagents** — 5 main-session tools + 3 commands, plus 2 subagent-only control tools:

| Tool                 | Description                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `subagent`           | Spawn a sub-agent in Rex or dispatch to a configured ACP profile (async)             |
| `subagent_interrupt` | Interrupt a Pi turn or cancel an ACP turn                                       |
| `subagent_terminate` | Request a hard stop; Pi runs remain registered until process exit is proven                 |
| `subagents_list`     | List available agent definitions                                                            |
| `subagent_resume`    | Resume a previous Pi subagent session (async)                                                 |

| Command                    | Description                          |
| -------------------------- | ------------------------------------ |
| `/plan`                    | Plan a rough idea or concrete request in the current conversation |
| `/iterate`                 | Fork into a subagent for quick fixes |
| `/subagent <agent> <task>` | Spawn a named agent directly         |

### Bundled Agents

| Agent             | Model                  | Role                                                                                     |
| ----------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| **planner**       | Opus (medium thinking) | Brainstorming — clarifies requirements, explores approaches, writes plans, creates todos |
| **scout**         | Haiku                  | Fast codebase reconnaissance — maps files, patterns, conventions                         |
| **worker**        | Sonnet                 | Implements tasks from todos — writes code, runs tests, makes polished commits            |
| **reviewer**      | Opus (medium thinking) | Reviews code for bugs, security issues, correctness                                      |
| **visual-tester** | Sonnet                 | Visual QA via Chrome CDP — screenshots, responsive testing, interaction testing          |

Agent discovery follows priority: **project-local** (`.pi/agents/`) > **global** (`~/.pi/agent/agents/`) > **package-bundled**. Override any bundled agent by placing your own version in the higher-priority location.

Definition parsing and effective model, thinking, tools, skills, system-prompt, and cwd resolution use the pinned `pi-agent-execution` contract. Discovery order and visible-only settings (`deny-tools`, spawning, auto-exit, interactive, and session mode) remain owned by this package. Rex-backed Pi sessions support activity snapshots, turn-level Escape, pane termination, session resume/fork, and user takeover, with no runtime timeout operation.

---

## Async Subagent Flow

```
1. Agent calls subagent()          → returns immediately ("started")
2. Sub-agent runs in a Rex pane      → widget shows live status
3. User keeps chatting             → main session fully interactive
4. Sub-agent requests completion   → widget shows `finishing`; pane and registry stay present
5. Child process exit is proven    → result steered back as a normal completion/failure
6. Main agent processes result     → continues with new context
```

Multiple subagents run concurrently — each steers its result back independently as it finishes. The live widget above the input tracks all running agents:

```
╭─ Subagents ───────────────────────────────── 3 running ─╮
│ 01:23  Scout: Auth (scout)            active · write 7m │
│ 00:45  Researcher (researcher)               stalled 4m │
│ 00:12  Scout: DB (scout)                      starting… │
╰─────────────────────────────────────────────────────────╯
```

Completion messages render with a colored background and are expandable with `Ctrl+O` to show the full summary and session file path.

### In-progress status updates

The widget tracks each Pi-backed sub-agent from a child-written runtime snapshot and labels it with a coarse state:

- `starting` — launched, but no valid child snapshot has been observed yet
- `active` — the child is doing observed runtime work: agent turn, provider request, streaming, or tool execution
- `waiting` — the child finished a turn and is intentionally open for more input or another stage
- `finishing` — completion was requested, but the parent is still waiting for proven process exit
- `stalled` — the parent has gone too long without a valid current child snapshot and can no longer trust the run is healthy
- `running` — fallback for native jobs without Pi child snapshots

These labels are no longer derived from session-file growth. Session JSONL is still used for transcript, resume, lineage, and result extraction, but Pi-backed liveness now comes from a small activity snapshot written by the child extension. Opaque provider tool-call IDs are preserved when short and display-safe; oversized or control-bearing IDs become stable SHA-256 observations in this snapshot only. The original Pi messages and tool correlation IDs are unchanged. A fixed internal watchdog marks a run as `stalled` when valid snapshots never appear, stop being readable, or stop matching the current child; valid long-running `active` or `waiting` states do not become `stalled` just because time passes. When a run enters `stalled` or recovers from it, the parent agent receives a steer message so it can react. All other status transitions stay in the widget only.

**Interactive subagents stay silent.** Long-running user-driven subagents (e.g. `planner`, or any `/iterate` fork) do not wake the parent session on `stalled`/`recovered` transitions — the user is working directly in the subagent's pane, and a steer message there would just burn an orchestrator turn on a no-op "still waiting" ping. The widget still updates normally, and child snapshots are still recorded/classified regardless of the `interactive` setting. By default, agents with `auto-exit: true` are treated as autonomous and get stall pings; agents without it are treated as interactive and stay quiet. Override per-agent with `interactive: true|false` in frontmatter, or per-spawn with `interactive: true|false` on the tool call.

#### Configuration

Status display is controlled by `config.json` in the extension directory. Copy `config.json.example` to get started:

```bash
cp config.json.example config.json
```

```json
{
  "status": {
    "enabled": true
  }
}
```

`config.json` is gitignored so local overrides don't get committed.

---

## Spawning Subagents

```typescript
// Named agent with defaults from agent definition
subagent({ name: "Scout", agent: "scout", task: "Analyze the codebase..." });

// Force a full-context fork for this spawn
subagent({ name: "Iterate", fork: true, task: "Fix the bug where..." });

// Agent defaults can choose a different session-mode via frontmatter
subagent({ name: "Planner", agent: "planner", task: "Work through the design with me" });

// Custom working directory
subagent({ name: "Designer", agent: "game-designer", cwd: "agents/game-designer", task: "..." });
```

### Parameters

| Parameter              | Type    | Default        | Description                                                                                       |
| ---------------------- | ------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `name`                 | string  | required       | Display name (shown in widget and pane title)                                                     |
| `task`                 | string  | required       | Task prompt for the sub-agent                                                                     |
| `agent`                | string  | —              | Load defaults from agent definition                                                               |
| `fork`                 | boolean | `false`        | Force the full-context fork mode for this spawn, overriding any agent `session-mode` frontmatter  |
| `interactive`          | boolean | derived        | Mark this spawn as interactive (don't wake the parent on stall/recovery). Defaults to the agent's `interactive` frontmatter, otherwise the inverse of `auto-exit`. |
| `model`                | string  | —              | Override agent's default model                                                                    |
| `systemPrompt`         | string  | —              | Append to system prompt                                                                           |
| `skills`               | string  | —              | Comma-separated skill names                                                                       |
| `tools`                | string  | —              | Comma-separated tool names                                                                        |
| `cwd`                  | string  | —              | Working directory for the sub-agent (see [Role Folders](#role-folders))                           |

Optional string overrides are trimmed. Blank or whitespace-only `model`, `skills`, `tools`, and `cwd` values are treated as omitted, so a named agent's configured default still applies.

### Rex backend

Start `pi` normally inside a Rex terminal on a same-user local server with Rex API 31 or newer (tested with API 31 and 32). Rex supplies `REX_BLOCK`; the plugin verifies the block and its session using `REX_SERVER` when available, or native `rex whoami` without autostart. Set `PI_SUBAGENT_REX_BIN` to an absolute path only to override CLI resolution.

- **Interactive:** start the Pi child in a split beside the parent without taking focus.
- **Background:** start the Pi child in an unfocused tab in the same Rex session. The tab and pane both use the task name and short run ID.

Placement uses the resolved `interactive` flag. `auto-exit` still controls lifetime independently. `subagent_resume` uses a split when retaining the Pi conversation and a background tab when auto-exiting. Escape goes to the exact child block. Hard-close is a request, not exit proof; the parent still waits for the existing completion evidence. An ambiguous launch reports its unique run label and is not retried or cleaned up by guessing a pane.

### Native runner versions

Trusted Claude and AGY profiles can set `runner-version-policy: patch-floor`. The installed CLI must report a stable version on the same major and minor as `runner-version`, with a patch at or above it. For example, `1.5.25` accepts `1.5.30`, but not `1.5.24`, `1.5.30-rc.1`, or `1.6.0`. To move to a new minor, update the profile after checking compatibility. Omit the policy or set it to `exact` when you need the exact build. The extension checks the executable already on PATH; it does not install, update, or substitute a runner.

### Delegation with harness permissions

A trusted user or package definition can select `runner: claude` or `runner: agy` and `permission-policy: harness`. For example:

```yaml
---
name: neon-delegate
runner: agy
permission-policy: harness
runner-version: 1.5.25
runner-version-policy: patch-floor
model: gemini-4-neon-low
auto-exit: true
interactive: false
---
Inspect the requested change and report findings without editing files.
```

This is a one-shot, local Rex job. Pi passes the body as guidance, leaves native tools, MCP servers, plugins, and hooks configured as they already are, and rejects requested enforced restrictions or Pi tool overrides before launch. **The example guidance does not prevent writes.** The person using the profile must trust the workspace and configure the receiving CLI's permissions. Claude requires existing saved native trust; no runner signs in, grants trust, or approves permission prompts on the user's behalf. AGY disables paid-credit fallback for the invocation with the documented [`useG1Credits`](https://antigravity.google/docs/cli/reference/) setting.

The host allows up to 30 minutes for a delegated Claude or AGY job, including startup. AGY gets the same budget as its print timeout. The host validates the CLI result separately from process exit and uses Rex's correlated process and block cleanup. A permission denial or invalid result is a failed delegation, even after exit zero. Google's [headless CLI contract](https://antigravity.google/docs/cli/headless/) puts soft denials on stderr and supplies a JSON result on stdout. AGY jobs with unclassified stderr are rejected; the private capture remains available. Fork, managed resume, interactive approval, and runner installation are out of scope. The same Claude adapter also supports an explicit read-only tool policy.

To exercise Pi placement and both delegated CLI paths with stub executables on a disposable Rex server, run `PI_TEST_REX_LIVE=1 PI_TEST_PI_BIN=/absolute/path/to/pi PI_SUBAGENT_REX_BIN=/absolute/path/to/rex node --test test/integration/rex-live.test.ts`. The test starts and stops its own Rex server without signing in. Add `PI_TEST_REX_DELEGATED_DEADLINE=1` to verify that Rex removes an AGY job when its deadline fires. The offline fixture verifies the 30-minute budget and accelerates that one timer; other timers and production behavior are unchanged.

### Claude read-only tool policy

The Claude adapter also accepts explicit tool restrictions: `Read`/`Glob`/`Grep`, `dontAsk`, no MCP, and an already trusted workspace. See [Claude native jobs](docs/claude-native-jobs.md) for the profile and preflight rules.

### Skill bootstrap

For Pi-backed launches, selected skills are resolved inside the child session, using that child's resource discovery, trust, precedence, and collision winner. The child prepends the canonical skill blocks to its first task input before the first provider request; it does not queue separate `/skill:` prompts or spend extra model turns loading them. Missing or unreadable required skills fail before provider work with a specific completion error.

The canonical selected skill content and source metadata are stored in the session's strict resume policy. A resumed child replays that immutable snapshot instead of rediscovering names or rereading files, so local skill changes cannot silently change an existing session's authority. `subagent_resume` cannot supply replacement skills.

---

## Discover delegation targets

Call `subagent_capabilities({ search: "claude" })` before choosing a route. The optional search matches the target ID, runner, provider route, or configured model. Each target includes the exact selector to pass to `subagent` (`agent` or `acpProfile`), placement, permission and version policies, available control types, and known blockers. The separate Pi model list reflects the parent's model scope, not the child's eventual authentication.

`preflight_required` means a target is configured with no known local blocker. It does **not** prove availability: launch still checks Rex identity, workspace trust, native runner version, and supported controls. The catalog does not run configured executables or connect to an ACP socket. An ACP profile whose model cannot be determined without a connection reports it as unknown. Provider-route names identify configured routes, not the model actually executed, and permission policies aren't proof of read-only filesystem isolation.

## Read-only council

`/skill:council` coordinates three approved, distinct provider routes through the normal subagent dispatcher. Each must see the same frozen revision behind a host-enforced read-only boundary. The skill attributes each result or blocker to its launch receipt and never substitutes a provider. It doesn't create a sandbox or grant access to a provider.

The offline Linux fixture exercises Pi, Claude and AGY routes with a private Rex server and a read-only Bubblewrap mount. Set `PI_TEST_REX_COUNCIL=1` alongside the usual `PI_TEST_REX_LIVE=1`, `PI_TEST_PI_BIN` and `PI_SUBAGENT_REX_BIN` inputs to run `node --test test/integration/rex-live.test.ts`. It uses fake native CLIs and an offline Pi provider, not live model accounts.

## Headless ACP profiles

Native Claude and AGY definitions keep their existing one-shot Rex runner and policy checks. ACP is a separate opt-in: a `command` profile starts one detached worker on the parent’s local Rex server or an explicitly configured remote Rex server. A `socket` profile connects to an externally managed worker. Managed local ACP requires a local Rex parent; managed remote ACP and external sockets do not require `REX_BLOCK`.

Set `PI_SUBAGENT_ACP_CONFIG` to an absolute, user-owned JSON file with mode `0600`. Every profile needs an absolute worker-side `cwd` and exactly one of `command` or `socket`. A managed command is an argv array starting with a trusted executable on the worker. Do not put secrets into argv. For a socket profile, use an owner-only directory and socket; a private Rex Unix-socket forward can carry a remote endpoint.

```json
{
  "local-worker": {
    "command": ["/absolute/path/to/acp-agent", "--stdio"],
    "cwd": "/absolute/path/to/local/checkout",
    "timeoutMs": 120000
  },
  "forwarded-worker": {
    "socket": "/run/user/1000/acp-private/worker.sock",
    "cwd": "/absolute/path/on/worker"
  },
  "managed-remote": {
    "command": ["/opt/acp/agent", "--stdio"],
    "cwd": "/private/tmp/worker-checkout",
    "remote": {
      "endpoint": "https://rex-worker.example.net",
      "hostId": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      "principalId": "12345678",
      "session": "session:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      "node": "/opt/node/bin/node",
      "relay": "/opt/acp/acp-worker.mjs",
      "socketDir": "/private/tmp/acp-sockets"
    }
  }
}
```

```typescript
subagent({ name: "Local check", task: "Run the approved check.", acpProfile: "local-worker" });
```

For managed remote ACP, take the endpoint, `hostId` and `principalId` from the approved server's `rex whoami --json` fields `endpoint`, `host_id` and `principal.user_id`. The session must already exist, and the server must authenticate the caller over Tailscale. Pre-stage Node, the matching `pi-extension/subagents/acp-worker.mjs` relay, and the agent executable yourself. Use the output of `pwd -P` for the worker's checkout and a short physical socket directory owned by the worker user with mode `0700`. The extension does not stage files, install software, or create sessions. After readiness it starts one Rex Unix-socket forward; the catalog does not contact the worker.

Use only `name`, `task` and `acpProfile` for an ACP dispatch. The worker must speak ACP v1 and advertise session close. The client denies permission requests and does not offer client-side filesystem or terminal capabilities; native tools on the host are not sandboxed by ACP. Use the returned run ID with `subagent_interrupt` to request cancellation. A disconnect or deadline never replays a prompt; inspect the owning Rex job before retrying. Managed runs return the Rex block receipt and separately report its observed exit. `subagent_terminate` can request closure of a managed block; block removal and ACP session close don’t prove process exit. An uncertain managed checkout is blocked from reuse in that parent session. Remote jobs also report forward cleanup separately. Rex may reconnect its transport, but Pi never reopens a dropped ACP connection or resubmits the task. Externally managed workers remain under their operator’s lifecycle control. ACP resume is not supported.

## Interrupting a running subagent

Use `subagent_interrupt` to cancel the active turn of a running Pi-backed subagent:

```typescript
subagent_interrupt({ id: "abcd1234" });
// or
subagent_interrupt({ name: "Scout" });
```

This sends Escape to the child pane, cancelling the in-progress model turn. The subagent session stays alive — the pane, session file, and background polling all remain intact. After the interrupt, the widget immediately moves the child back to `waiting`, and stale pre-interrupt snapshots are ignored. If the child starts work later, newer snapshots return it to `active`; completion, failure, and `caller_ping` still flow through normally.

This is a turn-level interrupt, not a method for forcibly terminating a subagent session.

> **Note:** ACP uses its own turn cancellation. One-shot native Claude and AGY jobs require `subagent_terminate` for a correlated hard stop.

### Hard termination

`subagent_terminate` requests pane closure. For Pi-backed runs, an accepted close request is not treated as proof that the child exited: the watcher and registry entry remain until the correlated wrapper record appears or the previously recorded child PID is confirmed absent. The tool can therefore acknowledge `termination_requested_unconfirmed`; it does not invent an exit code or signal. A spawning-capable child is not hard-terminated while its direct-child ownership is nonzero or unknown; the direct owner must finish or terminate those children first. Session shutdown requests closure of every directly owned child pane before relinquishing the process-local registry.

Normal Pi completion uses the same two-phase rule. `subagent_done`, `caller_ping`, and autonomous settlement record completion intent first, producing `finishing`. Successful explicit completion tools terminate their current tool batch, so Pi does not issue a trailing provider request that could replace the summary preceding the tool call. Delivery and cleanup happen only after the foreground Pi command returns and its wrapper records the shell status. The one-shot wrapper uses `node` from the child pane's `PATH`; this repository's Node-based Pi deployment provides it, but other platform environments have not been validated. Failure to write the wrapper record is diagnostic and is not process-exit evidence. No dependency fallback or automatic provisioning is attempted.

---

## caller_ping — Child-to-Parent Help Request

The `caller_ping` tool lets a subagent request help from its parent agent. When called, the child session **exits** and the parent receives a notification with the help message. The parent can then **resume** the child session with a response using `subagent_resume`.

**`caller_ping` parameters:**
- `message` (required): What you need help with

**`subagent_resume` parameters:**
- `sessionPath` (required): Path to the Pi child's `.jsonl` session
- `name` (optional): Display name for the resumed pane (defaults to `Resume`)
- `message` (optional): Follow-up prompt to send after resuming
- `autoExit` (optional): Whether the resumed session should auto-exit after its next response. Defaults to `true` for autonomous follow-up work; set `false` when resuming for an interactive handoff.

**Interaction flow:**
1. Child calls `caller_ping({ message: "Not sure which schema to use" })`
2. Child session exits (like `subagent_done`)
3. Parent receives a steer notification: *"Sub-agent Worker needs help: Not sure which schema to use"*
4. Parent resumes the child session via `subagent_resume` with the response
5. Child picks up where it left off with the parent's guidance

A Pi subagent records a versioned resume policy in its session when it first starts. Resume restores that session's agent identity, active-tool ceiling, denied tools, working directory, agent configuration root, explicit system-prompt routing, and canonical skill snapshot. The `autoExit` argument may change the resumed run's lifetime behavior, but it cannot widen authority or replace skills. Sessions without one valid package-owned policy bound to their exact session ID are rejected before a pane is created; use `pi --session` directly when intentionally opening an unrelated Pi session.

**Example:**
```typescript
// Inside a worker subagent
await caller_ping({
  message: "Found two conflicting migration files — should I use v1 or v2?"
});
// Session exits here. Parent receives the ping, then resumes this session
// with guidance like "Use v2, v1 is deprecated"
```

> **Note:** `caller_ping` is only available inside subagent contexts. Calling it from a standalone pi session returns an error.

---

## The `/plan` Workflow

The `/plan` command injects planning guidance into the current conversation. No scout or separate planner pane is required. Investigate source facts first; ask focused questions with recommendations only for consequential unknown goals or trade-offs.

```
/plan Add a dark mode toggle to the settings page
```

Draft one plain-English proposal (ordinarily 250–400 words): changed behavior/examples, unchanged scope, observable success checks, and consequential decisions. Routine reversible internal choices stay agent-owned; hard-to-undo commitments need evidence, alternatives, recovery limits, and explicit consent. Potential harm determines tests even if code rollback is cheap.

Tasks remain draft, with code examples or source references and inline acceptance checks. A fresh read-only reviewer checks the proposal and resolved tasks without inheriting the author's conversation; add a second technical check for hard-to-undo or high-harm work. Resolve findings with at most one fresh re-review, then pause on material blockers or incomplete review. Only the main author/orchestrator activates tasks after one explicit execution approval of the reviewed version. Planning-only stops with drafts; material changes need renewed consent, routine implementation choices do not.

Scouts remain optional. Deliberately delegated planners stay interactive and return through `subagent_done`; they do not authorize execution. Explicit grilling is opt-in. `/iterate` stays lightweight. Existing dependency checks, claims, real tests, post-code review, and contract validation still apply; see `agents/planner.md` and `pi-extension/subagents/plan-skill.md` for the handoff contract.

---

## The `/iterate` Workflow

For quick, focused work without polluting the main session's context.

```
/iterate Fix the off-by-one error in the pagination logic
```

This always forks the current session into a subagent with full conversation context. It does not inherit an agent default `session-mode`. Make the fix, verify it, and exit to return. The main session gets a summary of what was done.

---

## Custom Agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global):

```markdown
---
name: my-agent
description: Does something specific
model: anthropic/claude-sonnet-4-6
thinking: minimal
tools: read, bash, edit, write
session-mode: lineage-only
spawning: false
---

# My Agent

You are a specialized agent that does X...
```

### Frontmatter Reference

| Field         | Type    | Description                                                                                                                                                                                                                                                                 |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | string  | Agent name (used in `agent: "my-agent"`)                                                                                                                                                                                                                                    |
| `description` | string  | Shown in `subagents_list` output                                                                                                                                                                                                                                            |
| `model`       | string  | Default model (e.g. `anthropic/claude-sonnet-4-6`)                                                                                                                                                                                                                          |
| `thinking`    | string  | Thinking level: `minimal`, `medium`, `high`                                                                                                                                                                                                                                 |
| `tools`       | string  | Comma-separated **native pi tools only**: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`                                                                                                                                                                             |
| `skills`      | string  | Comma-separated skill names to auto-load                                                                                                                                                                                                                                    |
| `session-mode` | string | Default child-session mode: `standalone`, `lineage-only`, or `fork` |
| `spawning`    | boolean | Set `false` to deny all subagent-spawning tools                                                                                                                                                                                                                             |
| `deny-tools`  | string  | Comma-separated extension tool names to deny                                                                                                                                                                                                                                |
| `auto-exit`   | boolean | Auto-shutdown after the agent reaches `agent_settled` — no `subagent_done` call needed. If the user sends any input, auto-exit is permanently disabled and the user takes over the session. Recommended for autonomous agents (scout, worker); not for interactive ones (planner). Also determines the default value of `interactive` (see below). |
| `interactive` | boolean | derived        | Override whether stall/recovery transitions wake the parent session. Defaults to the inverse of `auto-exit`: autonomous agents (`auto-exit: true`) are non-interactive and get stall pings; agents without `auto-exit` are interactive and stay quiet. Explicit values take precedence. |
| `cwd`         | string  | Default working directory (absolute or relative to project root)                                                                                                                                                                                                            |
| `disable-model-invocation` | boolean | Hide this agent from discovery surfaces like `subagents_list`. The agent still remains directly invokable by explicit name via `subagent({ agent: "name", ... })`. |

---

Discovery still resolves precedence before visibility filtering. If a project-local hidden agent has the same name as a visible global or bundled agent, the hidden project agent wins and the lower-precedence agent does not appear in `subagents_list`.

### `session-mode`

Choose how a subagent session starts:

- `standalone` — default fresh session with no lineage link to the caller
- `lineage-only` — fresh blank child session with `parentSession` linkage, but no copied turns from the caller
- `fork` — linked child session seeded with the caller's prior conversation context

`lineage-only` is useful when you want session discovery and fork lineage UX to show the relationship later, but you do **not** want the child to inherit the parent's turns.

`fork: true` on the tool call always forces the `fork` mode for that specific spawn. `/iterate` uses this explicit override on purpose.

```yaml
---
name: planner
session-mode: lineage-only
---
```

### `auto-exit`

When set to `true`, the agent session requests shutdown automatically after `agent_settled` — no explicit `subagent_done` call is needed. `agent_end` alone is not sufficient because retries, compaction, or queued continuation may still follow.

**Behavior:**

- Shutdown is requested after the agent's final work reaches `agent_settled`
- The parent reports `finishing` until the wrapper proves the foreground Pi process returned
- If the user sends **any input** before the agent settles, auto-exit is permanently disabled for that session — the user takes over interactively
- If the process directly owns running subagents, auto-exit waits for their results instead of abandoning their process-local ownership. `subagent_done` and `caller_ping` likewise refuse to exit until directly owned children finish.
- The modeHint injected into the agent's task is adjusted accordingly: autonomous agents see "Complete your task autonomously." rather than instructions to call `subagent_done`

**When to use:**

- ✅ Autonomous agents (scout, worker, reviewer) that run to completion
- ❌ Interactive agents (planner, iterate) where the user drives the session

```yaml
---
name: scout
auto-exit: true
---
```

### `interactive`

Controls whether status transitions (`stalled`, `recovered`) wake the parent session with a steer message.

**Default:** the inverse of `auto-exit`. Autonomous agents (`auto-exit: true`) are non-interactive and ping the parent on stall/recovery; agents without `auto-exit` are interactive and stay quiet. Bare spawns with no agent defs (e.g. `/iterate` with `fork: true`) are treated as interactive.

**Why it exists:** Interactive agents can run for minutes or hours while the user thinks, types, and reads in the subagent's pane. Child snapshots still update the widget, but stalled/recovered supervision messages rarely need to wake the parent for user-driven sessions. Skipping the steer keeps the parent quiet until the child actually finishes.

**When to override:**

- Set `interactive: false` on an agent that doesn't auto-exit but you still want stall pings for
- Set `interactive: true` on an autonomous agent you'd rather check on yourself

```yaml
---
name: planner
# interactive defaults to true because auto-exit is not set
---
```

Or per spawn:

```typescript
subagent({ name: "Scout", agent: "scout", interactive: true, task: "..." });
```

---

## Tool Access Control

By default, every sub-agent can spawn further sub-agents. Control this with frontmatter:

### `spawning: false`

Denies all subagent lifecycle tools (`subagent`, `subagent_interrupt`, `subagents_list`, `subagent_resume`):

```yaml
---
name: worker
spawning: false
---
```

### `deny-tools`

Fine-grained control over individual extension tools:

```yaml
---
name: focused-agent
deny-tools: subagent
---
```

### Recommended Configuration

| Agent      | `spawning`  | Rationale                                    |
| ---------- | ----------- | -------------------------------------------- |
| planner    | _(default)_ | Legitimately spawns scouts for investigation |
| worker     | `false`     | Should implement tasks, not delegate         |
| researcher | `false`     | Should research, not spawn                   |
| reviewer   | `false`     | Should review, not spawn                     |
| scout      | `false`     | Should gather context, not spawn             |

---

## Role Folders

The `cwd` parameter lets sub-agents start in a specific directory with its own configuration:

```
project/
├── agents/
│   ├── game-designer/
│   │   └── CLAUDE.md          ← "You are a game designer..."
│   ├── sre/
│   │   ├── CLAUDE.md          ← "You are an SRE specialist..."
│   │   └── .pi/skills/        ← SRE-specific skills
│   └── narrative/
│       └── CLAUDE.md          ← "You are a narrative designer..."
```

```typescript
subagent({ name: "Game Designer", cwd: "agents/game-designer", task: "Design the combat system" });
subagent({ name: "SRE", cwd: "agents/sre", task: "Review deployment pipeline" });
```

Set a default `cwd` in agent frontmatter:

```yaml
---
name: game-designer
cwd: ./agents/game-designer
spawning: false
---
```

A `cwd` that resolves to the caller's current directory keeps the caller's Pi profile. When `cwd` switches to another directory containing `.pi/agent/`, that directory becomes the child's isolated `PI_CODING_AGENT_DIR`, including its settings, packages, authentication, and session storage. Use standard project resources such as `.pi/settings.json`, `.pi/agents/`, and `.pi/skills/` when the child should keep the caller's profile instead of replacing it.

---

## Tools Widget

Every sub-agent session displays a compact tools widget showing available and denied tools. Toggle with `Ctrl+J`:

```
[scout] — 12 tools · 4 denied  (Ctrl+J)              ← collapsed
[scout] — 12 available  (Ctrl+J to collapse)          ← expanded
  read, bash, edit, write, todo, ...
  denied: subagent, subagents_list, ...
```

---

## Requirements

- [pi](https://github.com/badlogic/pi-mono) — the coding agent
- For Pi, native Claude/AGY and managed local ACP: a same-user local Rex terminal on API 31 or later. Start `pi` normally there so it inherits `REX_BLOCK`.
- For managed remote ACP: the Rex CLI and an approved, configured remote Rex server. For external ACP: access to the configured private Unix socket. Neither requires a local Rex terminal.

---

## Acknowledgements

The sub-agent status supervision and turn-only interruption features were inspired by [RepoPrompt](https://repoprompt.com/)'s sub-agent snapshot polling and run cancellation features.

---

## License

MIT
