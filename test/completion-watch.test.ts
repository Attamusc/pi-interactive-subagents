import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname as dirnameOfCompletion, join } from "node:path";
import { tmpdir } from "node:os";
import { projectAgentRunStatus, reduceAgentRunEvidence } from "pi-agent-execution";
import { buildVisibleCompletionPaths, buildVisibleWrapperCommand, createChildCompletionRecorder } from "../pi-extension/subagents/completion.ts";
import { confirmRexProcessesGone, createVisibleCompletionState, observeVisibleCompletion, recordVisibleControl, waitForVisibleCompletion } from "../pi-extension/subagents/completion-watch.ts";

const tempDirs = new Set<string>();
function fixture(runId = "run") {
  const dir = mkdtempSync(join(tmpdir(), "completion-watch-"));
  tempDirs.add(dir);
  const paths = buildVisibleCompletionPaths(dir, runId);
  const sessionFile = join(dir, "session.jsonl");
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session" })}\n`);
  const recorder = createChildCompletionRecorder({ runId, childPid: process.pid, sessionFile, snapshotFile: paths.childSnapshot });
  return { dir, paths, sessionFile, recorder, state: createVisibleCompletionState(runId) };
}
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});
function writeWrapper(paths: ReturnType<typeof buildVisibleCompletionPaths>, runId: string, status = 0) {
  const command = buildVisibleWrapperCommand({ piCommand: `/bin/sh -c 'exit ${status}'`, runId, wrapperExitFile: paths.wrapperExit,
    wrapperStartFile: join(dirnameOfCompletion(paths.wrapperExit), "wrapper-start.json"), nodeExecutable: process.execPath });
  execFileSync("/bin/bash", ["--noprofile", "--norc", "-c", command], { env: { REX_BLOCK: "block:fixture" } });
}

describe("Rex original-process evidence", () => {
  const block = "block:owned";
  const missing = () => { throw Object.assign(new Error("No such process"), { code: "ESRCH" }); };

  it("does not infer exit from a closed pane, a mismatched record, or an alive wrapper", () => {
    const f = fixture();
    const wrapperStartFile = join(dirnameOfCompletion(f.paths.wrapperExit), "startup.json");
    f.recorder.record({ kind: "agent-ended" });
    const params = { state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit };
    observeVisibleCompletion(params);
    const proof = { block, wrapperStartFile };
    assert.equal(confirmRexProcessesGone(params, proof, missing), false);
    const startup = { version: 1, runId: "run", wrapperPid: process.pid + 1, address: "block:replacement", observedAt: new Date().toISOString() };
    writeFileSync(wrapperStartFile, JSON.stringify(startup));
    assert.equal(confirmRexProcessesGone(params, proof, missing), false);
    writeFileSync(wrapperStartFile, JSON.stringify({ ...startup, address: block }));
    assert.equal(confirmRexProcessesGone(params, proof, pid => { if (pid === process.pid) missing(); }), false);
    assert.equal(f.state.core.process.status, "running");
    assert.equal(confirmRexProcessesGone(params, proof, missing), true);
    assert.equal(f.state.core.process.status, "exited");
  });

  it("fails a Rex wrapper replay before it can replace the original PID or start Pi again", () => {
    const f = fixture();
    const wrapperStartFile = join(f.dir, "wrapper-start.json");
    const entered = join(f.dir, "entered");
    const command = buildVisibleWrapperCommand({ runId: "run", wrapperExitFile: f.paths.wrapperExit, wrapperStartFile, nodeExecutable: process.execPath, piCommand: `printf started >> "${entered}"` });
    const argv = ["-c", command];
    const opts = { env: { ...process.env, REX_BLOCK: block }, stdio: "pipe" as const };
    execFileSync("/bin/bash", argv, opts);
    const original = readFileSync(wrapperStartFile, "utf8");
    assert.throws(() => execFileSync("/bin/bash", argv, opts), { status: 125 });
    assert.equal(readFileSync(wrapperStartFile, "utf8"), original);
    assert.equal(readFileSync(entered, "utf8"), "started");
  });
});

describe("visible parent completion observer", () => {
  it("keeps completion intent nonterminal and presents finishing", () => {
    const f = fixture();
    f.recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done" });
    const status = observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    assert.equal(status.status, "finishing");
    assert.equal(status.terminal, false);
    assert.equal(f.state.core.process.status, "running");
  });

  it("delivers once only after settlement and wrapper exit using the fresh transcript offset", async () => {
    const f = fixture();
    writeFileSync(f.sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "old" }] } })}\n`);
    const offset = 1;
    writeFileSync(f.sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "old" }] } })}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "fresh" }] } })}\n`);
    f.recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done" });
    f.recorder.record({ kind: "agent-settled" });
    assert.equal(observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit }).terminal, false);
    writeWrapper(f.paths, "run");
    const result = await waitForVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit, sessionFile: f.sessionFile, transcriptStartLine: offset, sessionRef: f.sessionFile, signal: new AbortController().signal, interval: 1 });
    assert.equal(result.completion.output, "fresh");
    assert.equal(result.completion.errorMessage, undefined);
    assert.equal(result.completion.execution, "normal-exit");
    assert.equal(result.completion.sessionRef, f.sessionFile);
    assert.equal(observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit }).terminal, true);
  });

  it("delivers an explicit receipt even when the child only called tools", async () => {
    const f = fixture();
    const summary = "RECEIPT-74: build and test available";
    writeFileSync(f.sessionFile, JSON.stringify({ type: "message", message: {
      role: "assistant", content: [{ type: "toolCall", name: "subagent_done", arguments: { summary } }],
    } }) + "\n");
    f.recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done", summary });
    const params = { state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit };
    assert.equal(observeVisibleCompletion(params).terminal, false);
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");
    const result = await waitForVisibleCompletion({
      ...params, sessionFile: f.sessionFile, transcriptStartLine: 0, signal: new AbortController().signal, interval: 1,
    });
    assert.equal(result.completion.output, summary);
    assert.equal(result.completion.errorMessage, undefined);
  });

  it("prefers an explicit handoff over earlier prose and allows an empty legacy finish", async () => {
    for (const summary of ["Final receipt", undefined]) {
      const f = fixture();
      if (summary) {
        writeFileSync(f.sessionFile, JSON.stringify({ type: "message", message: {
          role: "assistant", content: [{ type: "text", text: "Earlier progress" }],
        } }) + "\n");
      }
      f.recorder.record({ kind: "completion-requested", reason: "done" },
        summary ? { kind: "done", summary } : { kind: "done" });
      f.recorder.record({ kind: "agent-settled" });
      writeWrapper(f.paths, "run");
      const result = await waitForVisibleCompletion({
        state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
        sessionFile: f.sessionFile, transcriptStartLine: 0, signal: new AbortController().signal, interval: 1,
      });
      assert.equal(result.completion.output, summary ?? "");
      assert.equal(result.completion.errorMessage, undefined);
    }
  });

  it("returns the full long report before an argument-free explicit done", async () => {
    const f = fixture();
    const review = "FINAL REVIEW\n".repeat(1000);
    writeFileSync(f.sessionFile, [
      { type: "session", id: "session-1" },
      { type: "message", id: "summary", message: { role: "assistant", content: [{ type: "text", text: review }] } },
      { type: "message", id: "done", message: { role: "assistant", content: [{ type: "toolCall", name: "subagent_done", arguments: {} }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    f.recorder.record({ kind: "completion-requested", reason: "done" }, { kind: "done" });
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");

    const result = await waitForVisibleCompletion({
      state: f.state,
      childSnapshotFile: f.paths.childSnapshot,
      wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile,
      transcriptStartLine: 1,
      signal: new AbortController().signal,
      interval: 1,
    });
    assert.equal(result.completion.output, review);
    assert.equal(result.completion.errorMessage, undefined);
  });

  it("does not recover stale text for non-explicit completion", async () => {
    const f = fixture();
    writeFileSync(f.sessionFile, [
      { type: "session", id: "session-1" },
      { type: "message", id: "stale", message: { role: "assistant", content: [{ type: "text", text: "STALE TEXT" }] } },
      { type: "message", id: "empty", message: { role: "assistant", content: [] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    f.recorder.record({ kind: "completion-requested", reason: "auto-exit" }, { kind: "done" });
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");

    const result = await waitForVisibleCompletion({
      state: f.state,
      childSnapshotFile: f.paths.childSnapshot,
      wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile,
      transcriptStartLine: 1,
      signal: new AbortController().signal,
      interval: 1,
    });
    assert.equal(result.completion.output, "");
    assert.equal(result.completion.errorMessage, undefined);
  });

  it("reports an unparseable fresh transcript instead of silently returning no findings", async () => {
    const f = fixture();
    writeFileSync(f.sessionFile, [
      JSON.stringify({ type: "session", id: "session-1" }),
      JSON.stringify({ type: "message", id: "fresh", message: { role: "assistant", content: [{ type: "text", text: "SYNTHETIC FINDINGS" }] } }),
      '{"synthetic_secret":"DO_NOT_ECHO_THIS',
    ].join("\n") + "\n");
    f.recorder.record({ kind: "completion-requested", reason: "auto-exit" }, { kind: "done" });
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");

    const result = await waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 1,
      signal: new AbortController().signal, interval: 1,
    });
    assert.equal(result.completion.execution, "normal-exit");
    assert.equal(result.completion.output, "");
    assert.equal(result.completion.errorMessage, "Subagent transcript could not be read or parsed; findings are unavailable.");
    assert.equal(result.completion.taskOutcome, "unknown");
    assert.deepEqual(result.completion.processExit, { kind: "shell", shellStatus: 0 });
    assert.doesNotMatch(result.completion.errorMessage, /DO_NOT_ECHO_THIS|synthetic_secret|SYNTHETIC FINDINGS/);
  });

  it("reports a missing fresh transcript instead of a successful empty observation", async () => {
    const f = fixture();
    f.recorder.record({ kind: "completion-requested", reason: "auto-exit" }, { kind: "done" });
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");
    rmSync(f.sessionFile);

    const result = await waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 1,
      signal: new AbortController().signal, interval: 1,
    });
    assert.equal(result.completion.execution, "normal-exit");
    assert.equal(result.completion.output, "");
    assert.equal(result.completion.errorMessage, "Subagent transcript could not be read or parsed; findings are unavailable.");
    assert.equal(result.completion.taskOutcome, "unknown");
    assert.deepEqual(result.completion.processExit, { kind: "shell", shellStatus: 0 });
    assert.doesNotMatch(result.completion.errorMessage, new RegExp(f.dir));
    assert.equal(Object.isFrozen(result.completion), true);
    assert.equal(Object.isFrozen(result.completion.processExit), true);
  });

  it("preserves a child error when fresh transcript retrieval also fails", async () => {
    const f = fixture();
    f.recorder.record({ kind: "completion-requested", reason: "agent-error" }, {
      kind: "error", errorMessage: "SYNTHETIC PROVIDER FAILURE", stopReason: "error",
    });
    f.recorder.record({ kind: "agent-settled" });
    writeWrapper(f.paths, "run");
    rmSync(f.sessionFile);

    const result = await waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 1,
      signal: new AbortController().signal, interval: 1,
    });
    assert.equal(result.completion.errorMessage, "SYNTHETIC PROVIDER FAILURE");
    assert.equal(result.completion.output, "");
    assert.equal(result.completion.execution, "agent-error");
    assert.equal(result.completion.taskOutcome, "unknown");
    assert.deepEqual(result.completion.processExit, { kind: "shell", shellStatus: 0 });
  });

  it("preserves abnormal-exit evidence when the fresh transcript is missing", async () => {
    const f = fixture();
    assert.throws(() => writeWrapper(f.paths, "run", 1), { status: 1 });
    rmSync(f.sessionFile);
    const result = await waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 1,
      signal: new AbortController().signal, interval: 1,
    });
    assert.equal(result.completion.errorMessage, "Shell command exited with status 1 without a graceful completion handshake");
    assert.equal(result.completion.execution, "transport-failure");
    assert.equal(result.completion.taskOutcome, "unknown");
    assert.deepEqual(result.completion.processExit, { kind: "shell", shellStatus: 1 });
  });

  for (const kind of ["host-start-failed", "transport-failed"] as const) {
    it(`preserves ${kind} evidence when the fresh transcript is missing`, async () => {
      const f = fixture();
      rmSync(f.sessionFile);
      const message = `SYNTHETIC ${kind} FAILURE`;
      f.state.core = reduceAgentRunEvidence(f.state.core, {
        kind, message, runId: "run", sourceId: "parent:run", sequence: 1,
        observedAt: new Date().toISOString(),
      });
      const result = await waitForVisibleCompletion({
        state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
        sessionFile: f.sessionFile, transcriptStartLine: 1,
        signal: new AbortController().signal, interval: 1,
      });
      assert.equal(result.completion.errorMessage, message);
      assert.equal(result.completion.execution, "transport-failure");
      assert.equal(result.completion.taskOutcome, "unknown");
      assert.equal(result.completion.processExit, undefined);
    });
  }

  it("ignores malformed, wrong-run, legacy exit, and screen-like files", () => {
    const f = fixture();
    mkdirSync(join(f.dir, "subagent-completion"), { recursive: true });
    writeFileSync(f.paths.childSnapshot, "not json");
    writeFileSync(`${f.sessionFile}.exit`, JSON.stringify({ type: "done" }));
    writeFileSync(join(f.dir, "screen.txt"), "__SUBAGENT_DONE_0__");
    assert.equal(observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit }).terminal, false);
    writeFileSync(f.paths.childSnapshot, JSON.stringify({ version: 1, runId: "old", sourceId: "pi-child:old" }));
    assert.equal(observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit }).terminal, false);
    assert.ok(f.state.diagnostics.length > 0);
  });

  it("retains parent control cause while child progress clears only turn escape", () => {
    const f = fixture();
    recordVisibleControl(f.state, { kind: "interrupt-requested", mode: "turn-escape" });
    assert.equal(projectAgentRunStatus(f.state.core).status, "interrupted");
    f.recorder.record({ kind: "progress", activity: "again", estimated: false });
    observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    assert.equal(f.state.core.control.status, "none");
    recordVisibleControl(f.state, { kind: "terminate-requested", mode: "process-signal" });
    f.recorder.record({ kind: "agent-settled" });
    observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    assert.equal(f.state.core.control.status, "terminate-requested");
  });

  it("rechecks an accepted termination until the recorded PID disappears", async () => {
    const f = fixture();
    f.recorder.record({ kind: "progress", estimated: false });
    observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    recordVisibleControl(f.state, { kind: "terminate-requested", mode: "process-signal" });
    const block = "block:fixture";
    const wrapperStartFile = join(f.dir, "wrapper-start.json");
    const wrapperPid = process.pid + 1;
    writeFileSync(wrapperStartFile, JSON.stringify({ version: 1, runId: "run", wrapperPid, address: block, observedAt: new Date().toISOString() }));
    let probes = 0;
    const result = await waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 0, sessionRef: f.sessionFile,
      signal: new AbortController().signal, interval: 1,
      rexProcess: { block, wrapperStartFile },
      processProbe(pid) { if (pid === wrapperPid && ++probes < 3) return; throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
    });
    assert.equal(probes, 3);
    assert.equal(result.completion.execution, "terminated");
    assert.deepEqual(result.completion.processExit, { kind: "process-not-found" });
  });

  it("rejects changed child identity and bounds alternating corruption diagnostics", () => {
    const f = fixture();
    f.recorder.record({ kind: "progress", estimated: false });
    observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    const foreign = createChildCompletionRecorder({ runId: "run", childPid: process.pid + 1, sessionFile: "/foreign", snapshotFile: f.paths.childSnapshot });
    foreign.record({ kind: "progress", estimated: false });
    foreign.record({ kind: "agent-settled" });
    for (let i = 0; i < 20; i++) {
      writeFileSync(i % 2 ? f.paths.childSnapshot : f.paths.wrapperExit, "{");
      observeVisibleCompletion({ state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit });
    }
    assert.equal(f.state.childPid, process.pid);
    assert.ok(f.state.diagnostics.length <= 8);
  });

  it("observes an onTick abort without installing a missed timer", async () => {
    const f = fixture();
    const controller = new AbortController();
    await assert.rejects(waitForVisibleCompletion({
      state: f.state, childSnapshotFile: f.paths.childSnapshot, wrapperExitFile: f.paths.wrapperExit,
      sessionFile: f.sessionFile, transcriptStartLine: 0, signal: controller.signal, interval: 10_000,
      onTick() { controller.abort("parent cancellation"); throw new Error("callback diagnostic"); },
    }), /parent cancellation/);
    assert.ok(f.state.diagnostics.some((message) => message.includes("callback diagnostic")));
  });
});
