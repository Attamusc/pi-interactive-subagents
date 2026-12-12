import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { closeRexChild, observeRexBlock, resolveRexConnection } from "../../pi-extension/subagents/rex.ts";

// Own the server as well as the test panes: the user's server is never a CLI target.
const checkDelegatedDeadline = process.env.PI_TEST_REX_DELEGATED_DEADLINE === '1';
const checkCouncil = process.env.PI_TEST_REX_COUNCIL === '1';
test("Rex: Pi lifecycle, restricted Claude, and delegated Claude and AGY jobs", { skip: process.env.PI_TEST_REX_LIVE !== "1", timeout: 50_000 }, async (t) => {
  const pi = process.env.PI_TEST_PI_BIN, rex = process.env.PI_SUBAGENT_REX_BIN;
  assert.ok(pi && rex && isAbsolute(pi) && isAbsolute(rex), "Set absolute PI_TEST_PI_BIN and PI_SUBAGENT_REX_BIN");
  const root = realpathSync(mkdtempSync("/tmp/pi-rex-live-"));
  const agent = join(root, "agent"), home = join(root, "home"), work = join(root, "work"), bin = join(root, "bin");
  for (const dir of [agent, home, work, bin, join(agent, "agents")]) mkdirSync(dir);
  symlinkSync(realpathSync(pi), join(bin, "pi"));
  symlinkSync(realpathSync(rex), join(bin, "rex"));
  const eventsFile = join(agent, "events.jsonl");
  writeFileSync(eventsFile, "");
  const snapshot = join(root, "snapshot");
  const council = checkCouncil ? (() => {
    const checkout = fileURLToPath(new URL("../..", import.meta.url));
    const args = ["-C", checkout];
    const revision = execFileSync("/usr/bin/git", [...args, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const bytes = execFileSync("/usr/bin/git", [...args, "show", `${revision}:README.md`]);
    mkdirSync(snapshot);
    writeFileSync(join(snapshot, "README.md"), bytes);
    return { revision, digest: createHash("sha256").update(bytes).digest("hex") };
  })() : undefined;
  for (const [name, autoExit] of [["rex-smoke-leaf", true], ["rex-smoke-retained", false]] as const) {
    writeFileSync(join(agent, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Offline Rex test\nmodel: rex-smoke/probe\nauto-exit: ${autoExit}\nspawning: false\nsession-mode: standalone\n---\nReturn the test marker.\n`);
  }
  writeFileSync(join(agent, "agents", "rex-smoke-claude.md"), `---
name: rex-smoke-claude
description: Offline native reviewer fixture
runner: claude
runner-version: 2.1.325
runner-version-policy: patch-floor
workspace-trust: existing
model: sonnet
auto-exit: true
interactive: false
native-tools: [Read, Glob, Grep]
permission-mode: dontAsk
native-allow: [Read, Glob, Grep]
native-deny: [Edit, Write, Bash, Agent]
---
Return fixture findings.
`);
  for (const [runner, version] of [["claude", "2.1.325"], ["agy", "1.5.25"]]) {
    const name = `rex-smoke-delegated-${runner}`;
    writeFileSync(join(agent, "agents", `${name}.md`), `---\nname: ${name}\nrunner: ${runner}\npermission-policy: harness\nrunner-version: ${version}\nrunner-version-policy: patch-floor\nmodel: fixture-model\nauto-exit: true\ninteractive: false\n---\nUse native permissions.\n`);
  }
  const fixtureTrust = { hasTrustDialogAccepted: true };
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [work]: fixtureTrust, ...(council && { [snapshot]: fixtureTrust }) } }));
  writeFileSync(join(bin, "claude"), `#!/bin/bash
if [[ "$1" = --version ]]; then printf '2.1.346 (Claude Code)\n'; exit; fi
if [[ "$*" = *'--output-format json'* ]]; then
  [[ "$*" != *'--tools '* && "$*" != *'--mcp-config '* && "$*" != *'--permission-mode '* ]] || exit 94
  if [[ "\${@: -1}" = *'Read the frozen council fixture at revision '* ]]; then
    exec node "$PI_TEST_COUNCIL_PEER" claude "\${@: -1}"
  fi
  [[ "\${@: -1}" = *'Literal $(fixture) prompt.' ]] || exit 95
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"permission_denials":[],"result":"Claude delegated marker"}'
  exit 0
fi
[[ "$*" = *'--tools Read,Glob,Grep --permission-mode dontAsk --permission-prompts none'* ]] || exit 91
[[ "$*" = *'--mcp-config {"mcpServers":{}}'* ]] || exit 92
[[ "\${@: -1}" = 'Literal $(fixture) prompt.' ]] || exit 93
printf '  native fixture finding\n\n'
printf '  native fixture stderr\n\n' >&2
`, { mode: 0o700 });
  writeFileSync(join(bin, "agy"), `#!/bin/bash
if [[ "$1" = --version ]]; then printf '1.5.30\\n'; exit; fi
[[ "$*" = *'{"useG1Credits":false}'* && "$*" = *'--print-timeout 1800s'* && "$*" != *'--mode '* && "$*" != *'--dangerously-skip-permissions'* ]] || exit 96
if [[ "\${@: -1}" = *'Read the frozen council fixture at revision '* ]]; then
  exec node "$PI_TEST_COUNCIL_PEER" agy "\${@: -1}"
fi
if [[ "\${@: -1}" = *'denial fixture'* ]]; then printf 'Permission denied for write_file\\n' >&2; fi
if [[ "\${@: -1}" = *'deadline fixture'* ]]; then exec /bin/sleep 90; fi
printf '%s\\n' '{"status":"SUCCESS","response":"AGY delegated marker"}'
`, { mode: 0o700 });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    packages: [], defaultProjectTrust: "never", defaultProvider: "rex-smoke", defaultModel: "probe",
    extensions: ["../../pi-extension/subagents/index.ts", "./deterministic-rex-provider.ts"].map(path => fileURLToPath(new URL(path, import.meta.url))).concat("-builtin:mcp", "-builtin:codemode"),
  }));
  const config = join(root, "init.lua");
  writeFileSync(config, "-- isolated test\n");
  const endpoint = `unix://${join(root, "rex.sock")}`;
  const profiles = join(root, "acp.json");
  writeFileSync(profiles, JSON.stringify({ "managed-fixture": {
    cwd: work, timeoutMs: 8000, command: [realpathSync(process.execPath), fileURLToPath(new URL("./rex-acp-peer.ts", import.meta.url))],
  } }), { mode: 0o600 });
  const runtime = join(root, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  const env = { HOME: home, XDG_RUNTIME_DIR: runtime, PATH: `${bin}:${dirname(realpathSync(process.execPath))}:/usr/bin:/bin`, TERM: "xterm-256color", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent,
    PI_SUBAGENT_ACP_CONFIG: profiles, ...(council && {
      PI_TEST_COUNCIL_CWD: snapshot, PI_TEST_COUNCIL_REVISION: council.revision,
      PI_TEST_COUNCIL_PEER: fileURLToPath(new URL("./rex-council-fixture.ts", import.meta.url)),
    }) };
  const cli = (...args: string[]) => execFileSync(rex, ["--autostart=false", "--server", endpoint, "--timeout", "3s", ...args], { env, cwd: work, encoding: "utf8", timeout: 5000, stdio: "pipe" });
  const json = (...args: string[]) => JSON.parse(cli(...args));
  const serverArgs = ["server", "run", "--listen", endpoint, "--state-dir", join(root, "state"), "--config", config, "--no-fs"];
  const proc = council ? spawn("/usr/bin/bwrap", ["--unshare-user", "--unshare-net", "--die-with-parent", "--ro-bind", "/", "/",
    "--dev", "/dev", "--tmpfs", "/tmp", "--bind", root, root, "--ro-bind", snapshot, snapshot, "--", rex, ...serverArgs], { env, cwd: work, stdio: "ignore" })
    : spawn(rex, serverArgs, { env, cwd: work, stdio: "ignore" });
  const exit = once(proc, "exit");
  const owner = () => {
    const reply = json("whoami", "--json");
    if (council && reply.pid !== proc.pid) {
      assert.match(readFileSync(`/proc/${reply.pid}/status`, "utf8"), new RegExp(`^PPid:\\s*${proc.pid}$`, "m"));
    } else {
      assert.equal(reply.pid, proc.pid);
    }
    assert.equal(reply.endpoint, endpoint);
    assert.ok(Number.isSafeInteger(reply.api_revision) && reply.api_revision >= 31);
    return reply;
  };
  const rows = () => readFileSync(eventsFile, "utf8").split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
  function waitFor<T>(read: () => T | undefined, timeoutMs = 12000): Promise<T> {
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown, result?: T) => {
        stop.close(); clearTimeout(timeout);
        if (error) reject(error); else resolve(result!);
      };
      const check = () => {
        try { const result = read(); if (result !== undefined) finish(undefined, result); }
        catch (error) { finish(error); }
      };
      const stop = watch(eventsFile, check);
      const timeout = setTimeout(() => finish(new Error("Offline agent fixture did not produce the expected evidence")), timeoutMs);
      check();
    });
  }
  let anchor: string | undefined, session: string | undefined;
  try {
    await delay(700);
    assert.equal(owner().session_count, 0);
    const created = json("new", "rex-backend-smoke", "--window", "Parent fixture", "-c", work, "--shell=none", "--env", `REX_SERVER=${endpoint}`, "--json", "--", pi, "--no-mcp", "--no-context-files", "--tools", "subagent,subagent_interrupt,subagent_terminate,subagent_resume,subagent_capabilities", "--thinking", "off", "Run the offline fixture.");
    session = created.session_id;
    anchor = created.initial_windows[0].block_ids[0];
    const children = await waitFor(() => {
      const children = rows().filter(e => e.event === "start" && e.owner !== "root");
      return children.length === 2 ? children : undefined;
    });
    const rootStart = rows().find(e => e.event === "start" && e.owner === "root");
    assert.equal(rootStart.block, anchor);
    assert.equal(rootStart.muxOverridePresent, false, "the parent must discover Rex without a mux override");
    const { windows, active_window_id } = json("session", "inspect", session!, "--json");
    const inspectBlock = (block: string) => json("block", "inspect", "-s", session!, block, "--json").block;
    const windowOf = (block: string) => inspectBlock(block).window_id;
    const parentWindow = windowOf(anchor!);
    const parentTab = windows.find(w => w.window_id === parentWindow);
    assert.equal(active_window_id, parentWindow);
    assert.equal(parentTab.focused_block_id, anchor);
    assert.equal(parentTab.label, "Parent fixture");
    assert.equal(windowOf(children.find(e => e.owner === "Visible").block), parentWindow);
    const background = inspectBlock(children.find(e => e.owner === "Background").block);
    assert.notEqual(background.window_id, parentWindow);
    assert.match(background.label, /^Background \[[a-f0-9]{8}\]$/);
    assert.equal(windows.find(w => w.window_id === background.window_id).label, background.label);
    writeFileSync(join(agent, "release"), "release\n");
    const results = await waitFor(() => rows().find(e => e.event === "settled" && e.results.length >= 2)?.results);
    assert.equal(results.length, 2);
    for (const child of children) {
      assert.equal(child.muxOverridePresent, false, "Rex children use inherited block identity without a mux override");
      const result = results.find(e => e.name === child.owner);
      assert.equal(result?.sessionFile, child.session);
      assert.equal(result?.exitCode, 0);
      assert.match(String(result.rendered), new RegExp(`REX_RESULT_${child.owner}`));
      assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    }
    const blocks = () => json("block", "ls", "-s", session!, "--json").blocks.map(b => b.block_id);
    assert.deepEqual(blocks(), [anchor]);

    const send = (target: string, text: string) => {
      cli("send", "-s", session!, "-b", target, text);
      cli("send-key", "-s", session!, "-b", target, "enter");
    };
    const childFact = (event: string, pid?: number) => waitFor(() => rows().find(e => e.owner === "Retained" && e.event === event && (pid === undefined || e.pid === pid)));
    const termination = (count: number) => waitFor(() => rows().find(e => e.owner === "root" && e.event === "settled"
      && e.results.filter(r => r.name === "Retained" && r.error === "terminated").length === count));
    send(anchor!, "fixture spawn retained");
    const original = await childFact("start");
    await childFact("settled", original.pid);
    assert.equal(windowOf(original.block), parentWindow);
    const originalWrapper = json("block", "call", "-s", session!, "-b", original.block, "process").child.pid;
    cli("focus", "-s", session!, original.block);
    assert.equal(json("session", "inspect", session!, "--json").windows.find(w => w.window_id === parentWindow).focused_block_id, original.block);
    send(original.block, "fixture user takeover");
    await childFact("takeover", original.pid);
    cli("focus", "-s", session!, anchor!);
    send(anchor!, "fixture interrupt retained");
    await childFact("interrupted", original.pid);
    assert.ok(blocks().includes(original.block));
    assert.doesNotThrow(() => process.kill(original.pid, 0));
    assert.equal(rows().flatMap(e => e.results ?? []).filter(r => r.name === "Retained").length, 0);

    send(anchor!, "fixture terminate retained");
    await termination(1);
    assert.throws(() => process.kill(original.pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(originalWrapper, 0), { code: "ESRCH" });
    assert.deepEqual(blocks(), [anchor]);
    send(anchor!, "fixture resume retained");
    const resumed = await waitFor(() => rows().find(e => e.event === "start" && e.owner === "Retained" && e.pid !== original.pid));
    assert.equal(resumed.session, original.session);
    assert.notEqual(resumed.block, original.block);
    assert.equal(windowOf(resumed.block), parentWindow);
    await childFact("settled", resumed.pid);
    send(resumed.block, "fixture question");
    await childFact("question", resumed.pid);
    const connection = await resolveRexConnection({ REX_BLOCK: anchor, REX_SERVER: endpoint, PI_SUBAGENT_REX_BIN: rex });
    await closeRexChild({ ...connection, block: background.block_id });
    const wrapper = json("block", "call", "-s", session!, "-b", resumed.block, "process").child;
    const observe = await observeRexBlock({ ...connection, block: resumed.block }, wrapper.pid);
    if (!observe?.blocked) for (const method of ["process", "program_status"]) {
      console.error(method, JSON.stringify(json("block", "call", "-s", session!, "-b", resumed.block, method)));
    }
    assert.deepEqual(observe, { wrapperPid: wrapper.pid, blocked: "question" });
    await delay(7500); // One sampling window plus time for the CLI and parent repaint.
    const parentView = cli("capture", "-s", session!, "-b", anchor!, "--trim");
    assert.match(parentView, /blocked · question/);
    assert.doesNotMatch(parentView, /Offline fixture question/);
    send(anchor!, "fixture terminate retained");
    await termination(2);
    assert.throws(() => process.kill(resumed.pid, 0), { code: "ESRCH" });
    assert.deepEqual(blocks(), [anchor]);
    send(anchor!, "fixture run native reviewer");
    const review = await waitFor(() => rows().find(e => e.owner === "root" && e.event === "settled"
      && e.results.some(r => r.name === "Native reviewer"))?.results.find(r => r.name === "Native reviewer"));
    assert.equal(review.runner, "claude");
    assert.equal(review.exitCode, 0, review.nativeDiagnostics);
    assert.equal(review.capabilities.resume, "unsupported");
    assert.equal(review.capabilities.timeout, "unsupported");
    assert.equal(review.capabilities.termination, "rex-block-close");
    assert.equal(readFileSync(review.outputFile, "utf8"), "  native fixture finding\n\n");
    assert.equal(review.nativeDiagnostics, "Native stderr:   native fixture stderr\n\n");
    assert.equal(review.hostEvidence.nativeEntry.state, "absent");
    assert.deepEqual(blocks(), [anchor]);
    send(anchor!, "fixture run harness delegates");
    const delegated = await waitFor(() => rows().find(e => e.owner === "root" && e.event === "settled"
      && e.results.filter(r => r.name.startsWith("Delegated ")).length === 3)?.results.filter(r => r.name.startsWith("Delegated ")));
    for (const job of delegated) {
      assert.equal(job.nativeReference.selector.kind, "one-shot");
      assert.equal(job.capabilities.resume, "unsupported");
      assert.equal(job.capabilities.timeout, "process-deadline");
      assert.equal(job.hostEvidence.nativeEntry.state, "absent");
      if (job.name === "Delegated denied") {
        assert.equal(job.exitCode, 1);
        assert.match(job.errorMessage, /denied a permission request/);
        assert.doesNotMatch(job.rendered, /AGY delegated marker/);
      } else {
        assert.equal(job.exitCode, 0, job.nativeDiagnostics);
        assert.match(job.rendered, new RegExp(job.runner === "agy" ? "AGY delegated marker" : "Claude delegated marker"));
      }
    }
    assert.deepEqual(blocks(), [anchor]);
    if (checkDelegatedDeadline) {
      send(anchor!, "fixture run delegated deadline");
      const timedOut = await waitFor(() => rows().filter(e => e.owner === "root" && e.event === "settled")
        .flatMap(e => e.results).find(r => r.name === "Deadline AGY"));
      assert.deepEqual(rows().filter(e => e.event === "deadline-armed").map(e => e.timeoutMs), [1_800_000]);
      assert.equal(timedOut.exitCode, 1);
      assert.equal(timedOut.completion.execution, "timed-out");
      assert.equal(timedOut.hostEvidence.nativeEntry.state, "absent");
      assert.deepEqual(blocks(), [anchor]);
    }
    send(anchor!, "fixture query capabilities");
    const catalog = await waitFor(() => rows().find(e => e.event === "tool" && e.tool === "subagent_capabilities")?.details);
    assert.equal(catalog.backend, "rex");
    for (const [id, runner, model] of [
      ["agent:rex-smoke-delegated-claude", "claude", "fixture-model"],
      ["agent:rex-smoke-delegated-agy", "agy", "fixture-model"],
      ["agent:rex-smoke-leaf", "pi", "rex-smoke/probe"],
      ["acp:managed-fixture", "acp", null],
    ]) {
      const target = catalog.targets.find(candidate => candidate.id === id);
      assert.equal(target?.runner, runner);
      assert.equal(target.configuredModel, model);
      assert.equal(target.status, "preflight_required");
      if (runner === "claude" || runner === "agy") assert.equal(target.runnerVersionPolicy, "patch-floor");
    }
    assert.ok(catalog.piModels.some(model => model.provider === "rex-smoke" && model.model === "probe"));
    assert.deepEqual(blocks(), [anchor]);

    send(anchor!, "fixture run managed acp");
    const acpResult = await waitFor(() => rows().filter(e => e.owner === "root" && e.event === "settled")
      .flatMap(e => e.results).find(r => r.name === "Managed ACP"));
    const ack = rows().find(e => e.event === "tool" && e.tool === "subagent" && e.details?.name === "Managed ACP")?.details;
    assert.equal(ack?.status, "started");
    assert.equal(acpResult.id, ack.id);
    assert.deepEqual(acpResult.rexJob, ack.rexJob);
    assert.equal(acpResult.sessionId, "managed-rex-acp");
    assert.equal(acpResult.sessionClosed, true);
    assert.deepEqual(acpResult.workerExit, { status: "exited", exitCode: 0 });
    assert.match(acpResult.rendered, /Managed ACP worker marker/);
    const listing = json("api", "call", "-s", session!, "session.list_blocks");
    assert.equal(listing.blocks.find(block => block.block_id === ack.rexJob.block).placement, "detached");
    assert.equal(json("block", "call", "-s", session!, "-b", ack.rexJob.block, "process").last_exit.exit_code, 0);
    if (council) {
      const before = blocks();
      send(anchor!, "fixture run council duplicate");
      await waitFor(() => rows().find(e => e.event === "council-blocked"));
      assert.deepEqual(blocks(), before);
      assert.ok(!rows().some(e => e.event === "tool" && e.details?.name?.startsWith("Council ")));

      send(anchor!, "fixture run council");
      const verdicts = await waitFor(() => rows().find(e => e.event === "settled"
        && e.results.filter(r => r.name.startsWith("Council ")).length === 3)?.results.filter(r => r.name.startsWith("Council ")));
      const launches = rows().filter(e => e.event === "tool" && e.tool === "subagent" && e.details?.name?.startsWith("Council "));
      assert.equal(launches.length, 3);
      for (const [runner, route] of [["pi", "pi:rex-smoke"], ["claude", "native:claude"], ["agy", "native:agy"]]) {
        const result = verdicts.find(r => r.name === `Council ${runner}`);
        const receipt = launches.find(e => e.details.name === result.name).details;
        assert.equal(result.agent, receipt.agent);
        if (runner === "pi") {
          assert.ok(receipt.sessionFile);
          assert.equal(result.sessionFile, receipt.sessionFile);
        } else {
          assert.deepEqual(result.nativeReference, receipt.nativeReference);
          assert.equal(result.hostEvidence.block, receipt.hostEvidence.block);
          assert.equal(result.hostEvidence.instance, receipt.hostEvidence.instance);
          assert.equal(result.hostEvidence.nativeEntry.state, "absent");
        }
        assert.equal(result.exitCode, 0, `${runner}: ${result.errorMessage ?? result.nativeDiagnostics ?? ""}`);
        assert.ok(String(result.rendered).includes(`COUNCIL ${route} ${council.revision} ${council.digest} read-only`));
      }
      assert.deepEqual(blocks(), before);
      t.diagnostic(`Council: Pi, Claude and AGY fixtures read ${council.revision}:${council.digest}, denied writes with EROFS; duplicate routes launched nothing.`);
    }
  } catch (error) {
    console.error(rows().filter(e => e.event === "start" || e.event === "tool" && e.details?.runner === "claude"));
    const blocks = new Set([anchor, ...rows().map(e => e.block)].filter(Boolean));
    for (const block of blocks) {
      try { console.error(cli("capture", "-s", session!, "-b", block, "--trim").slice(-1800)); } catch {}
    }
    throw error;
  } finally {
    try {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { owner(); cli("server", "stop"); }
        catch { proc.kill("SIGTERM"); }
      }
      const [code] = await Promise.race([exit, delay(5500, ["timeout"], { ref: false })]);
      assert.equal(code, 0, "disposable server must exit cleanly");
    } finally { rmSync(root, { recursive: true }); }
  }
});
