import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { __test__ } from '../pi-extension/subagents/index.ts';
import { observeRexNativeExit } from '../pi-extension/subagents/rex-native.ts';

test('Rex correlates Pi and Claude capture and keeps the delegated deadline', { timeout: 10_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rex-native-')));
  const socket = join(root, 'rex.sock');
  const server = createServer();
  await new Promise<void>(resolve => server.listen(socket, resolve));
  chmodSync(socket, 0o600);
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const bin = join(root, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/bin/bash
if [[ "$1" = --version ]]; then printf '2.1.325 (Claude Code)\\n'; exit; fi
if [[ "\${@: -1}" = *'delegated budget fixture'* ]]; then
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"permission_denials":[],"result":"delegated result"}'
  exit
fi
[[ "$*" = *'--tools Read,Glob,Grep --permission-mode dontAsk --permission-prompts none'* ]] || exit 91
[[ "$*" = *'--mcp-config {"mcpServers":{}}'* ]] || exit 92
[[ "\${@: -1}" = 'literal $() input' ]] || exit 93
printf '  exact output\\n\\n'
printf '  exact stderr\\n\\n' >&2
`, { mode: 0o700 });
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
  const rex = join(bin, 'rex');
  writeFileSync(rex, `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const {existsSync} = require('node:fs');
const args = process.argv.slice(7);
const [command, sub] = args;
let response;
if (command === 'whoami') response = { api_revision: 31, principal: { kind: 'peer', transport: 'unix', uid: process.getuid() }, endpoint: process.argv[4], instance_id: 'fixture' };
else if (command === 'block' && sub === 'inspect') response = { block: { block_id: 'block:parent', creator_name: 'com.superlogical.terminal' }, session_id: 'session:fixture' };
else if (command === 'api' && sub === 'call' && args[4] === 'session.new_window') {
  const {window_label, layout: {block}} = JSON.parse(args.at(-1));
  if (window_label !== block.label) process.exit(96);
  const [file, ...argv] = block.options.command;
  const wrapper = spawnSync(file, argv, { cwd: block.options.cwd, env: {...process.env, REX_BLOCK: 'block:child'} });
  if (wrapper.status !== 0) process.exit(94);
  response = { window_id: 'window:child', block_ids: ['block:child'] };
} else if (command === 'block' && sub === 'close' && args.at(-1) === 'block:child') {
  if (existsSync(process.env.HOME + '/manually-closed')) process.exit(3);
  response = {};
} else if (command === 'api' && sub === 'call' && args[2] === 'target.resolve') {
  const query = JSON.parse(args.at(-1)).queries[0];
  response = { results: [existsSync(process.env.HOME + '/retain-child')
    ? { query, status: 'resolved', target: { kind: 'session', session_id: 'session:fixture' } }
    : { query, status: 'not_found' }] };
}
else process.exit(95);
console.log(JSON.stringify(response));
`, { mode: 0o700 });
  const env = { HOME: root, PI_CODING_AGENT_DIR: root, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, REX_BLOCK: 'block:parent', REX_SERVER: socket, PI_SUBAGENT_REX_BIN: rex,
    CLAUDE_CONFIG_DIR: undefined, CLAUDE_CODE_IGNORE_PERSISTED_TRUST: undefined, BASH_ENV: undefined };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const agentDir = join(root, 'agents');
  mkdirSync(agentDir);
  const profile = `---
name: reviewer
runner: claude
model: opus
runner-version: 2.1.325
workspace-trust: existing
auto-exit: true
interactive: false
native-tools: [Read, Glob, Grep]
permission-mode: dontAsk
native-allow: [Read]
native-deny: [Edit, Write, Bash, Agent]
---
Inspect the fixture.
`;
  const agentPath = join(agentDir, 'reviewer.md');
  const params = { name: 'reviewer', agent: 'reviewer', task: 'literal $() input' };
  const ctx = { cwd: root, sessionManager: { getSessionFile: () => join(root, 'session.jsonl'), getSessionDir: () => root, getSessionId: () => 'fixture' } };
  for (const [line, replacement] of [
    ['native-tools: [Read, Glob, Grep]', 'native-tools: [Bash]'],
    ['native-allow: [Read]', 'native-allow: [Read, Write]'],
    ['permission-mode: dontAsk', 'permission-mode: manual'],
    ['permission-mode: dontAsk', 'permission-mode: dontAsk\nmcp:\n  fixture:\n    command: /usr/bin/false'],
  ]) {
    writeFileSync(agentPath, profile.replace(line, replacement));
    await assert.rejects(__test__.launchSubagent(params, ctx), /one-shot read-only Claude/i);
  }
  writeFileSync(agentPath, profile);
  const running = await __test__.launchSubagent(params, ctx);
  const spec = { block: running.rexHost!.block, runId: running.runId, start: running.rexProcess!.wrapperStartFile,
    exit: running.rexNativeExitFile!, capture: running.nativeCapturePaths! };
  assert.equal(observeRexNativeExit({ ...spec, block: 'block:wrong' }), undefined);
  assert.equal(observeRexNativeExit(spec, () => {}), undefined, 'live original process prevents a green outcome');
  assert.equal(observeRexNativeExit({ ...spec, exit: `${spec.exit}.missing` })?.output, undefined, 'process absence alone is not a normal exit');
  // Simulate an old job whose original wrapper is still running on the first two observations.
  running.startTime -= 6 * 60_000;
  let probes = 0;
  const result = await __test__.watchSubagent(running, new AbortController().signal, {
    visibleInterval: 5,
    processProbe(pid, signal) { if (++probes > 2) process.kill(pid, signal); },
  });
  assert.equal(running.terminationRequestState, undefined, 'job age must not request cancellation');
  assert.equal(result.exitCode, 0, result.nativeDiagnostics);
  assert.equal(result.summary, '  exact output\n\n');
  assert.equal(result.nativeDiagnostics, 'Native stderr:   exact stderr\n\n');
  assert.equal(result.outputCapture?.complete, true);
  assert.equal(running.rexNativeRemoved, true);
  assert.equal(result.hostEvidence && 'block' in result.hostEvidence && result.hostEvidence.block, 'block:child');
  assert.equal(result.hostEvidence && 'address' in result.hostEvidence, false);

  writeFileSync(join(agentDir, 'delegate.md'), `---
name: delegate
description: Delegated Claude budget fixture
runner: claude
permission-policy: harness
runner-version: "2.1.325"
model: opus
auto-exit: true
interactive: false
---
Return the fixture result.
`);
  const delegated = await __test__.launchSubagent({ name: 'Delegate', agent: 'delegate', task: 'delegated budget fixture' }, ctx);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const delegatedResult = await __test__.watchSubagent(delegated, new AbortController().signal);
  const budgets = timeout.mock.calls.map(call => call.arguments[0]);
  timeout.mock.restore();
  assert.ok(budgets.includes(1_800_000), `Expected the 30-minute Claude budget; observed ${budgets}`);
  assert.equal(delegatedResult.exitCode, 0, delegatedResult.nativeDiagnostics);
  assert.equal(delegatedResult.summary, 'delegated result');
  assert.equal(delegated.rexNativeRemoved, true);

  const stopped = await __test__.launchSubagent(params, ctx);
  // Model a close that leaves no wrapper status, after both original PIDs are absent.
  rmSync(stopped.rexNativeExitFile!);
  const abort = new AbortController(); abort.abort();
  const interrupted = await __test__.watchSubagent(stopped, abort.signal, { visibleInterval: 5 });
  assert.equal(interrupted.error, 'cancelled');
  assert.equal(interrupted.exitCode, 1);
  assert.equal(interrupted.outputCapture?.complete, false);
  assert.equal(interrupted.summary, '  exact output\n\n');

  const manuallyClosed = await __test__.launchSubagent(params, ctx);
  rmSync(manuallyClosed.rexNativeExitFile!);
  const closedMarker = join(root, 'manually-closed');
  writeFileSync(closedMarker, '');
  __test__.registerRunningSubagent(manuallyClosed);
  t.after(() => __test__.releaseRunningSubagent(manuallyClosed.id));
  const closed = await __test__.watchSubagent(manuallyClosed, new AbortController().signal, { visibleInterval: 5 });
  assert.equal(closed.exitCode, 1);
  assert.equal(closed.completion?.execution, 'transport-failure');
  assert.equal(closed.outputCapture?.complete, false);
  assert.equal(closed.summary, '  exact output\n\n');
  assert.equal(__test__.runningSubagents.has(manuallyClosed.id), false);
  rmSync(closedMarker);

  writeFileSync(join(root, 'retain-child'), '');
  const retained = await __test__.launchSubagent(params, ctx);
  __test__.registerRunningSubagent(retained);
  t.after(() => __test__.releaseRunningSubagent(retained.id));
  const removalFailed = await __test__.watchSubagent(retained, new AbortController().signal);
  assert.equal(removalFailed.exitCode, 1);
  assert.notEqual(removalFailed.completion?.execution, "normal-exit");
  assert.match(removalFailed.errorMessage ?? '', /Rex block .* removal unconfirmed/);
  assert.equal(__test__.runningSubagents.has(retained.id), true);
  rmSync(join(root, 'retain-child'));
  __test__.releaseRunningSubagent(retained.id);

  writeFileSync(join(bin, 'pi'), `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.HOME + '/pi-invocation.json', JSON.stringify({
  argv: process.argv.slice(2), surface: process.env.PI_SUBAGENT_SURFACE,
}));
`, { mode: 0o700 });
  const task = "Literal '$(fixture)' task.";
  writeFileSync(ctx.sessionManager.getSessionFile(), JSON.stringify({ type: 'session', version: 3, id: 'fixture', timestamp: new Date().toISOString(), cwd: root }) + '\n');
  for (const fork of [true, false]) {
    const pi = await __test__.launchSubagent({ name: 'Pi fixture', task, interactive: false, tools: 'read', fork }, ctx);
    const { argv, surface } = JSON.parse(readFileSync(join(root, 'pi-invocation.json'), 'utf8'));
    assert.equal(surface, 'block:child');
    assert.equal(argv[argv.indexOf('--session') + 1], pi.sessionFile);
    assert.match(argv[argv.indexOf('-e') + 1], /subagent-done\.ts$/);
    assert.match(argv[argv.indexOf('--tools') + 1], /^read(?:,|$)/);
    if (fork) {
      assert.equal(argv.at(-1), task);
      assert.equal(argv.filter(arg => arg === task).length, 1);
      assert.ok(pi.transcriptStartLine > 0);
    } else {
      assert.match(argv.at(-1), /^@/);
      assert.equal(readFileSync(argv.at(-1).slice(1), 'utf8').split(task).length, 2);
      assert.ok(!argv.some(arg => arg.includes(task)));
    }
  }
});
