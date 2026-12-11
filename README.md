# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono) — spawn, orchestrate, and manage sub-agent sessions in multiplexer panes. **Fully non-blocking** — the main agent keeps working while subagents run in the background.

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

Supported multiplexers:

- [cmux](https://github.com/manaflow-ai/cmux)
- [tmux](https://github.com/tmux/tmux)
- [zellij](https://zellij.dev)
- [WezTerm](https://wezfurlong.org/wezterm/) (terminal emulator with built-in multiplexing)

Start pi inside one of them:

```bash
cmux pi
# or
tmux new -A -s pi 'pi'
# or
zellij --session pi   # then run: pi
# or
# just run pi inside WezTerm — no wrapper needed
```

Core is selected automatically when `HC_TERMINAL_SOCKET` and a valid `HC_TERMINAL_ID` are inherited. Optional: set `PI_SUBAGENT_MUX=herdr|cmux|tmux|zellij|wezterm` to force a classic backend, or `PI_SUBAGENT_MUX=herdr-core` to require Core explicitly (see below).

If your shell startup is slow and subagent commands sometimes get dropped before the prompt is ready, set `PI_SUBAGENT_SHELL_READY_DELAY_MS` to a higher value (defaults to `500`):

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500
```

Subagent panes are created without stealing keyboard focus (cmux, tmux). Launch commands target child surfaces by explicit ID, so focus and command delivery are independent. Note: the `interactive` option controls parent status notifications, not terminal focus.

## What's Included

### Extensions

**Subagents** — 5 main-session tools + 3 commands, plus 2 subagent-only control tools:

| Tool                 | Description                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `subagent`           | Spawn a sub-agent in a dedicated multiplexer pane (async — returns immediately)             |
| `subagent_interrupt` | Interrupt a running Pi-backed subagent's current turn                                       |
| `subagent_terminate` | Request a hard stop; Pi runs remain registered until process exit is proven                 |
| `subagents_list`     | List available agent definitions                                                            |
| `subagent_resume`    | Resume a previous sub-agent session (async)                                                 |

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

Definition parsing and effective model, thinking, tools, skills, system-prompt, and cwd resolution use the pinned `pi-agent-execution` contract. Discovery order and visible-only settings (`deny-tools`, spawning, auto-exit, interactive, and session mode) remain owned by this package. Its declared host profile is `visibleHerdrCapabilities`: persistent Pi sessions, activity snapshots, turn-level Escape, pane termination, session resume/fork, and user takeover, with no runtime timeout operation.

---

## Async Subagent Flow

```
1. Agent calls subagent()          → returns immediately ("started")
2. Sub-agent runs in mux pane      → widget shows live status
3. User keeps chatting             → main session fully interactive
4. Sub-agent requests completion   → widget shows `finishing`; pane and registry stay present
5. Child process exit is proven    → result steered back as a normal completion/failure
5. Main agent processes result     → continues with new context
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

### Herdr task labels

Herdr peers publish guarded presentation metadata such as `Pi | Scout: Auth`. Titles and labels are control-stripped and capped at 80 Unicode codepoints; narrow sidebar rows can still clip them. This does not change canonical harness identity, status, session identity, focus, or attention handling. A metadata failure stops launch; a newly created pane is closed, and a failed close names the retained pane.

### Herdr Core backend

Without an override, inherited `HC_TERMINAL_SOCKET` plus a syntactically valid `HC_TERMINAL_ID` (`t` followed by lowercase letters/digits) selects Core before classic indicators. Launch validates the live inherited terminal; stale or unsupported Core context fails closed without falling back. Explicit `PI_SUBAGENT_MUX` choices remain authoritative, including `herdr-core`, which never falls back. Without Core context, classic detection retains its order (Herdr, cmux, tmux, zellij, WezTerm). Core requires the pinned `pi-agent-execution` Core profile, a Node-hosted Pi CLI, and a live inherited Core terminal. Interactive children additionally require the parent's unique space/tab/pane placement in Core's `herdr-app` layout document, maintained by a desktop or mobile client. No desktop `herdr-app` executable or app-home configuration is needed. The extension does not install or start Core or a client.

Launch and resume prepare one artifact-backed Bash wrapper before `terminal.run`. The wrapper invokes the canonical parent Pi package entrypoint with the parent's absolute Node executable, preserves PATH and the selected profile, and derives its surface from its own Core identity. Pi-only identity and immutable launch/resume policy are assigned inline rather than inherited by Core recovery shells. Private startup and exit records distinguish the original wrapper from a later recovery shell; a recovery shell never means the original Pi continued or succeeded.

Presentation follows the resolved `interactive` flag on both launch and resume. Interactive placement comes from captured-endpoint, Core-identity-checked `doc.get({name:"herdr-app"})` reads. With no `on` parameter, this reads the captured Core's machine-owned local layout, not a merged multi-machine view. The parser validates the document envelope and recursive block/row/column/stack shape, requiring document-wide uniqueness of space IDs, tab IDs and nonempty node IDs. Supported block content kinds are terminal, mod, tab (including its context alias), and agent; unknown kinds fail closed. Only terminal blocks are matched by exact address; a remote-qualified address such as `remote/t1` cannot match local `t1`. Parent space/tab labels are optional hints; supplied hints must match the document. Missing, ambiguous or malformed parent placement stops before `terminal.run`. Children carry the derived space/tab labels; the client adopts them without plugin layout writes or focus commands. Bounded polling verifies the exact child occurs once in the expected space/tab with a distinct pane; failure uses the existing owned kill/remove cleanup. Autonomous children omit adoption labels and remain Core parented child-agent rows, available through peek; they require neither parent labels nor layout document reads. Explicit `interactive` overrides the inferred presentation, not the agent's independent `auto-exit` policy: an auto-exit agent still closes after its turn. For a retained session, use a non-auto-exit agent or resume with `autoExit: false`; resume presentation is the inverse of that flag. Core terminal names combine a sanitized task-title prefix with the existing run ID suffix (up to 32 ASCII characters total), so repeated task titles do not collide. The extension never renames the parent tab, writes the layout document, or issues create/split/focus commands.

Fake-Core tests cover document placement, client adoption, launch/resume and cleanup, with desktop CLI invocation forbidden. Earlier native smoke testing on Core 0.1.19 and herdr-app 0.1.14 covered autonomous spawn and interactive resume, including placement, focus preservation, result delivery and cleanup. A separate Core 0.1.21 mobile-only probe confirmed labeled terminal adoption into the same tab/different pane for an unlabeled parent, visibility without focus stealing, and native cleanup; it was a placement probe, not an end-to-end plugin launch test. Opening peek and the inverse native mode combinations were not exercised.

Escape uses the captured Core owner. Hard termination requests Core terminal kill; removal is a separate cleanup step after completion evidence. Unknown exit is not success, and a still-running original wrapper prevents Pi-disappearance fallback. Failed setup remains in direct-child ownership accounting, including launches whose acknowledgment could not be confirmed. Ordinary shutdown or reload reconciles those runs by their captured endpoint/Core ID, parent, run label and wrapper path; it never submits a replacement launch or targets an ambiguous address. Failed setup reports its tool error once, without a later completion result. Accepted kills are not repeated when only removal needs retrying. Persistent cleanup failure writes a private, bounded recovery descriptor under the run's artifact directory and reports its path on stderr; unknown addresses/PIDs stay unknown. Fatal parent/owner loss is best-effort native policy, not a cleanup guarantee.

### Rex backend

Start `pi` normally inside a Rex terminal on a same-user local server with Rex API 31 or newer (tested with API 31 and 32). Rex supplies `REX_BLOCK`; the plugin verifies the block and its session using `REX_SERVER` when available, or native `rex whoami` without autostart. No mux environment variable needs to be set manually. Explicit `PI_SUBAGENT_MUX` overrides still win, and existing mux markers take precedence over an inherited Rex block when running inside an inner multiplexer. Set `PI_SUBAGENT_REX_BIN` to an absolute path only to override the bundled CLI.

- **Interactive:** start the Pi child in a split beside the parent without taking focus.
- **Background:** start the Pi child in an unfocused tab in the same Rex session. The tab and pane both use the task name and short run ID. Rex does not have Herdr Core’s child-agent row/peek presentation.

Placement uses the resolved `interactive` flag. `auto-exit` still controls lifetime independently. `subagent_resume` uses a split when retaining the Pi conversation and a background tab when auto-exiting. Escape goes to the exact child block. Hard-close is a request, not exit proof; the parent still waits for the existing completion evidence. An ambiguous launch reports its unique run label and is not retried or cleaned up by guessing a pane.

Rex also supports one-shot Claude jobs from a trusted read-only profile: `Read`/`Glob`/`Grep`, `dontAsk`, no MCP, and an already trusted workspace. Copilot, broader enforced Claude profiles, and managed native resume still require Herdr Core. Remote Rex connections are not supported by this adapter.

### Delegation with harness permissions

A trusted user or package definition can select `runner: claude` or `runner: agy` and `permission-policy: harness`. For example:

```yaml
---
name: neon-delegate
runner: agy
permission-policy: harness
runner-version: 1.5.25
model: gemini-4-neon-low
auto-exit: true
interactive: false
---
Inspect the requested change and report findings without editing files.
```

This is a one-shot, local Rex job. Use Codex or Copilot only through their separately supported routes; they are not part of this permission mode. Pi passes the body as guidance, leaves native tools, MCP servers, plugins, and hooks configured as they already are, and rejects requested enforced restrictions or Pi tool overrides before launch. **The example guidance does not prevent writes.** The person using the profile must trust the workspace and configure the receiving CLI's permissions. Claude requires existing saved native trust; no runner signs in, grants trust, or approves permission prompts on the user's behalf. AGY disables paid-credit fallback for the invocation with the documented [`useG1Credits`](https://antigravity.google/docs/cli/reference/) setting.

The host allows up to 30 minutes for a delegated Claude or AGY job, including startup. AGY gets the same budget as its print timeout. The host validates the CLI result separately from process exit and uses Rex's existing correlated process and block cleanup. A permission denial reported by the CLI or invalid result is a failed delegation, even after exit zero. Google's [headless CLI contract](https://antigravity.google/docs/cli/headless/) puts soft denials on stderr and supplies a JSON result on stdout. AGY jobs with unclassified stderr are rejected rather than reported as successful; the private capture remains available. Fork, managed resume, interactive approval, and runner installation are out of scope. Existing explicit Claude permissions profiles retain their behavior.

To exercise Pi placement and both delegated CLI paths with stub executables on a disposable Rex server, run `PI_TEST_REX_LIVE=1 PI_TEST_PI_BIN=/absolute/path/to/pi PI_SUBAGENT_REX_BIN=/absolute/path/to/rex node --test test/integration/rex-live.test.ts`. The test starts and stops its own Rex server without signing in. Add `PI_TEST_REX_DELEGATED_DEADLINE=1` to verify that Rex removes an AGY job when its deadline fires. The offline fixture verifies the 30-minute budget and accelerates that one timer; other timers and production behavior are unchanged.

### Copilot native jobs (development contract 2)

A trusted global-user or installed-package definition may select `runner: copilot` with an explicit `runner-version`, native `model`, `native-allow`/`native-deny` arrays, `workspace-trust: existing|session`, `auto-exit: true`, and effective `interactive: false`. Project native fields and project shadows of trusted native roles fail before launch; origin comes from canonical host discovery, never frontmatter. Ordinary project Pi precedence remains supported. Explicit unknown agent names fail before launch; calls without an agent still launch Pi. Tool schemas reject unknown fields. Errors are scoped to the requested declared name (or filename fallback): a requested invalid native definition or shadow fails, while unrelated invalid files do not disable ordinary Pi roles. Legacy Pi-only symlinks may resolve outside discovery roots but receive no native origin authority; native escapes still fail. Definition hashes cover the same bytes consumed by parsing.

This path requires Core but does not resolve or launch a child Pi runtime. It finds the installed `copilot` on the host PATH and verifies the requested cache manifest/app under the installed toolchain's `~/.copilot/pkg/<platform>-<arch>/<version>` layout. It never installs, updates, probes an account, strips a provider prefix, or changes the model. The actual child prefix is `/usr/bin/env COPILOT_AUTO_UPDATE=false <PATH-entry> --prefer-version <version>`. The target is validated without replacing the invoked PATH entry, preserving mise shim argv[0] dispatch. Canonical `thinking: off` maps to native reasoning `none`; other supported reasoning levels pass through unchanged. Headless text flags are `--silent --stream off --no-color --output-format text`; each new job gets a host-generated unique `--name`, and only session-trust definitions receive `--trust-folder`. Grants come solely from the trusted definition. All shell tokens are escaped independently. Existing native integrations can still initialize; these permissions are not an OS sandbox.

Core remains the foreground process/pipeline and control owner. An ordinary pipefail/noclobber wrapper (umask077) tees complete current-job stdout to an exclusively created0600 private file and streams it to Core; stderr is a separate private diagnostic file. A correlated post-pipeline status proves capture drained. The model sees at most a UTF-8-safe64KiB stdout tail with explicit source/path/truncation and diagnostics, not a full native conversation export. The watcher requires correlated `finished`, actual Core `reason: exited`, process status and confirmed capture; null/unknown reasons do not invent parent control requests or become success. Invocation completion leaves taskOutcome unknown and fabricates no usage. Busy/transport/invalid-reply/timeouts continue observation; identity loss/Core changes/not-found retain an unconfirmed owned run. Local capture reads retry; unconfirmed capture retains raw files. Abort, terminate and shutdown share the existing owner promise and an accepted/ambiguous-sent kill guard. A preflight failure or definite Core rejection allows a later explicit retry; a sent kill with an uncertain reply is only re-observed, never blindly resent. Cleanup/capture failures are included in human/model diagnostics.

The ordinary pre-exec entry shell records its own PID and run ID before exec, in a private sidecar. A wrapper finishing after a stop is not native closure: controlled cleanup also requires the known entry PID to be absent (signal0/ESRCH), or it remains unconfirmed on alive/EPERM/missing evidence. Natural complete pipeline/status evidence remains valid. Core is the only production termination controller; the extension never kills the entry PID directly and does not certify unrecorded descendants. A real kill may lack final capture status: after an accepted stop and confirmed Core finish, missing status goes directly to the entry probe and truthful partial-capture path, including during ordinary session shutdown. Confirmed entry/Core closure may remove the terminal with explicitly partial output, never normal success; otherwise owner state and raw files are retained with a recovery descriptor.

Stop/cleanup observation has a ten-second caller budget, returning unconfirmed instead of blocking session shutdown indefinitely. Old-module polling is detached on shutdown/reload; already in-flight RPCs retain their finite transport timeouts but cannot submit a late kill after the stop deadline. An active parent's ordinary observer can continue until closure or its stop budget. Recovery descriptors preserve the exact Core owner and known entry PID for uncertain cases. After a shared sleeping/in-flight observer detaches, cleanup may run the existing observation once more for a cached finished Core program after an accepted stop or a natural `exited` finish, using the same deadline and without another kill or read RPC. For exactly missing final status in that stopped state, a known-alive entry may be probed twice more at 25ms intervals within the remaining deadline (at most50ms per proof pass); EPERM/missing/unconfirmed evidence is not retried this way. A partial-capture recovery receipt can remain after proven closure as historical evidence, not an active owner.

Native definitions accept only undefined or `session-mode: new` mode and reject fork/lineage, Pi tool controls, nonblank model/skill/prompt overrides and explicit Pi system-prompt modes. Blank optional overrides inherit defaults as on Pi. Selected native skills are supplied by the **parent** Pi catalog (`getCommands()`), never a child Pi session or Copilot skill discovery. Only winning `user` + `top-level|package` provenance is accepted. Missing provenance fails closed when configured trusted roots cannot establish it; file paths or frontmatter assertions alone are not trust proof. The canonical file bytes and skill directory are captured once, then compiled with the role, task-tool binding hint and task into a headless prompt bounded to60KiB. Oversize/NUL or unsupported prompt modes fail before Core launch, without truncating instructions. No `--add-dir`, duplicate skill tree or native system-prompt replacement is implied.

A separate **read-only, rejection-only** public-SDK inventory covers SDK-resolved project roots, ancestor `.agents` skills, configured paths and installed project packages. It supplies names, never prompt bodies. Project-name collisions reject even if the parent catalog's winner is trusted; symlinks retain project scope. Disabled project skill candidates count conservatively. Any project extension (including disabled extensions, excluding SDK built-ins) blocks selected-skill delivery because dynamic `resources_discover` paths cannot be observed without executing it. Inventory uses custom read-only settings storage, empty global package settings, and missing-package `error`, never installation, file locks or extension execution. `PI_OFFLINE` plus configured project packages fails closed. Forcing project trust here only over-approximates reads/rejections, including when the parent distrusts that project. This is not a claim to enumerate custom embedded `skillsOverride`/loader hidden losers or hidden temporary CLI resources; temporary winners still reject, while user-extension resources retain user authority. Same-user filesystem races/tampering are outside this origin boundary.

Standard MCP declarations use only `{home}`, `{node}`, `{parentCwd}`, `{managedSessionId}` and `{env.PI_TODO_PATH}` literal substitutions. Per-job `--additional-mcp-config` JSON uses local stdio servers. The task binding explicitly sets current trusted host Node and `env.HOME`; it carries captured parent cwd, one `--store-override=<literal>` token (including `--store-override=`), stable managed actor and trusted action list. No general Pi-tool exporter, shell evaluation, secret-environment copy or inherited task-store fallback is added. A required missing task binding fails before Core. `todo(...)` role examples refer to MCP server `tasks`, tool `todo`, without duplicating role bodies.

Use `subagent_resume({managedSessionId, message, agent?, autoExit?})` for a **closed** managed native invocation. The ID is caller-owned, not a terminal address, native-history selector or snapshot path. Exactly one of it and Pi `sessionPath` is required. Native resumes require a nonblank follow-up message and `autoExit` omitted/true; `agent` is native-only trusted same-runner profile selection. Pi file resume uses `sessionPath`; `name` is Pi-only. Claude native jobs use the same managed native resume contract. Caller transcript custom entries plus runtime records retain native name, scope literals, stable actor, skill bytes and definition origin/hash—never executable commands/grants/runtime paths. Only the current caller branch is restored. Active, launch-unconfirmed and closure-unconfirmed invocations cannot resume concurrently. A branch without the recorded launch cannot gain authority merely because an abandoned invocation closes; returning to an unclosed branch record remains conservatively blocked.

Default resume re-discovers the trusted definition and requires matching hash and origin. Missing/changed definitions block until explicit trusted profile selection; project definitions/shadows cannot supply that profile. Default skill bytes, cwd, native name and task actor stay captured, while host HOME/Node and executable policy are current trusted runtime values. Explicit profiles resolve their own trusted skills/grants/actions without treating prior grants as authority. New Core programs use the same managed `--resume <name>`, not `--name` or a new conversation. Worker-controlled sidecars do not create resume authority. Caller records prevent model-path/project injection, not same-user shell tampering. No definitions are installed or activated by this change. Read-only argv/config tests do not certify live native permission denial or an OS sandbox.

Malformed or future-version native records do not disable Pi/Claude startup or result delivery; native resume still rejects the invalid branch. Failure to persist closure after proven Core/native cleanup is reported independently: resources release, but durable native authority stays open/unproven. A definite preparation failure or explicitly refused run with verified zero owned matches can restore the **prior** closed record, never fabricate closure for the failed attempt. Restoration requires the same caller, a still-valid runtime and the current branch's latest record matching that attempt. Lost acknowledgements, setup-cleanup uncertainty and any possibly launched/owned run remain open and blocked; they are not retried automatically. Fresh definition lookup uses caller cwd for project precedence/shadows, not the host process cwd.

Development verification consumes the coordinator-verified contract-2 npm tarball as a no-save/no-lockfile overlay. The published dependency pin remains unchanged until the separate release gate; this is not a clean released-pin installation claim. Deterministic tests use private fake Core sockets and fake CLI executables only, with no live credentials or default Core connection.

### Claude native jobs

Trusted `runner: claude` jobs use private current-job capture. Herdr Core supports managed native resume for explicit permission profiles. Rex supports only the one-shot routes described above. See [Claude native jobs](docs/claude-native-jobs.md) for version, trust, permission, MCP and skill controls.

### Skill bootstrap

For Pi-backed launches, selected skills are resolved inside the child session, using that child's resource discovery, trust, precedence, and collision winner. The child prepends the canonical skill blocks to its first task input before the first provider request; it does not queue separate `/skill:` prompts or spend extra model turns loading them. Missing or unreadable required skills fail before provider work with a specific completion error.

The canonical selected skill content and source metadata are stored in the session's strict resume policy. A resumed child replays that immutable snapshot instead of rediscovering names or rereading files, so local skill changes cannot silently change an existing session's authority. `subagent_resume` cannot supply replacement skills.

---

## Interrupting a running subagent

Use `subagent_interrupt` to cancel the active turn of a running Pi-backed subagent:

```typescript
subagent_interrupt({ id: "abcd1234" });
// or
subagent_interrupt({ name: "Scout" });
```

This sends Escape to the child pane, cancelling the in-progress model turn. The subagent session stays alive — the pane, session file, and background polling all remain intact. After the interrupt, the widget immediately moves the child back to `waiting`, and stale pre-interrupt snapshots are ignored. If the child starts work later, newer snapshots return it to `active`; completion, failure, and `caller_ping` still flow through normally.

This is a turn-level interrupt, not a method for forcibly terminating a subagent session.

> **Note:** Turn-only interrupt supports Pi-backed subagents only. Native Claude and Copilot jobs require `subagent_terminate` for a correlated hard stop.

### Hard termination

`subagent_terminate` requests pane closure. For Pi-backed runs, an accepted close request is not treated as proof that the child exited: the watcher and registry entry remain until the correlated wrapper record appears or the previously recorded child PID is confirmed absent. The tool can therefore acknowledge `termination_requested_unconfirmed`; it does not invent an exit code or signal. A spawning-capable child is not hard-terminated while its direct-child ownership is nonzero or unknown; the direct owner must finish or terminate those children first. Session shutdown requests closure of every directly owned child pane before relinquishing the process-local registry.

Normal Pi completion uses the same two-phase rule. `subagent_done`, `caller_ping`, and autonomous settlement record completion intent first, producing `finishing`. Successful explicit completion tools terminate their current tool batch, so Pi does not issue a trailing provider request that could replace the summary preceding the tool call. Delivery and cleanup happen only after the foreground Pi command returns and its wrapper records the shell status. The one-shot wrapper uses `node` from the child pane's `PATH`; this repository's Node-based Pi deployment provides it, but other platform environments have not been validated. Failure to write the wrapper record is diagnostic and is not process-exit evidence. No dependency fallback or automatic provisioning is attempted.

---

## caller_ping — Child-to-Parent Help Request

The `caller_ping` tool lets a subagent request help from its parent agent. When called, the child session **exits** and the parent receives a notification with the help message. The parent can then **resume** the child session with a response using `subagent_resume`.

**`caller_ping` parameters:**
- `message` (required): What you need help with

**`subagent_resume` parameters:**
- Exactly one of `sessionPath` (Pi child `.jsonl`) or `managedSessionId` (caller-owned native reference)
- `agent` (native only, optional): Trusted same-runner profile; never raw grants or snapshot paths
- `name` (Pi only, optional): Display name for the resumed pane (defaults to `Resume`)
- `message` (optional for Pi, required for native headless jobs): Follow-up prompt to send after resuming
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
- One supported multiplexer:
  - [cmux](https://github.com/manaflow-ai/cmux)
  - [tmux](https://github.com/tmux/tmux)
  - [zellij](https://zellij.dev)
  - [WezTerm](https://wezfurlong.org/wezterm/)

```bash
cmux pi
# or
tmux new -A -s pi 'pi'
# or
zellij --session pi   # then run: pi
# or
# just run pi inside WezTerm
```

Optional backend override:

```bash
export PI_SUBAGENT_MUX=cmux   # or tmux, zellij, wezterm
```

---

## Acknowledgements

The sub-agent status supervision and turn-only interruption features were inspired by [RepoPrompt](https://repoprompt.com/)'s sub-agent snapshot polling and run cancellation features.

---

## License

MIT
