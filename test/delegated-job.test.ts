import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAgentDefinition } from 'pi-agent-execution';
import { prepareNativeJob, readNativeJsonResult } from '../pi-extension/subagents/native-job.ts';

for (const runner of ['claude', 'agy'] as const) {
  test(`${runner} receives guidance without translated permissions`, t => {
    const root = mkdtempSync(join(tmpdir(), 'delegated-job-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const work = join(root, 'work');
    mkdirSync(work);
    const source = { path: join(root, 'agent.md'), origin: { kind: 'global-user' as const, canonicalRoot: root, canonicalPath: join(root, 'agent.md') },
      content: `---\nname: delegate\nrunner: ${runner}\npermission-policy: harness\nrunner-version: 1.2.3\nmodel: fixture-model\nauto-exit: true\ninteractive: false\n---\nInspect; don't edit.` };
    const parsed = parseAgentDefinition(source, { requiredFields: ['name'] });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const logged = join(root, 'argv');
    writeFileSync(join(root, runner), `#!/bin/sh\nif [ "$1" = --version ]; then printf '%s\\n' '${runner === 'claude' ? '1.2.3 (Claude Code)' : '1.2.3'}'; exit 0; fi\nprintf '%s\\0' "$@" >"$HOME/argv"\n`, { mode: 0o700 });
    const env = { HOME: root, PATH: `${root}:/usr/bin:/bin` };
    const context = { parentCwd: work, managedSessionId: 'candidate', nativeName: 'not-used', env };
    const params = { name: 'review', task: 'Inspect $(bad) literally' };
    if (runner === 'claude') {
      assert.throws(() => prepareNativeJob(parsed.definition, params, context), /existing trusted workspace/);
      writeFileSync(join(root, '.claude.json'), JSON.stringify({ projects: { [work]: { hasTrustDialogAccepted: true } } }));
    }
    assert.throws(() => prepareNativeJob(parsed.definition, { ...params, tools: 'read' }, context), /enforced restrictions/);
    assert.throws(() => prepareNativeJob(parsed.definition, params, { ...context, env: { ...env, PI_DENY_TOOLS: 'bash' } }), /enforced restrictions/);
    assert.throws(() => prepareNativeJob({ ...parsed.definition, delegated: { runnerVersion: '1.2.4' } }, params, context), /does not match/);
    const selected = { ...parsed.definition, metadata: { ...parsed.definition.metadata, 'runner-version-policy': 'patch-floor' },
      delegated: { runnerVersion: '1.2.1' } };
    const incompatible = join(root, 'incompatible');
    mkdirSync(incompatible);
    writeFileSync(join(incompatible, runner), `#!/bin/sh\nprintf '%s\\n' '${runner === 'claude' ? '1.3.1 (Claude Code)' : '1.3.1'}'\n`, { mode: 0o700 });
    assert.throws(() => prepareNativeJob(selected, params, { ...context, env: { ...env, PATH: `${incompatible}:${env.PATH}` } }),
      /1\.3\.1 does not match runner-version 1\.2\.1 \(patch-floor\)/);
    assert.equal(existsSync(logged), false, 'version preflight must not launch the native task');
    const job = prepareNativeJob(selected, params, context);
    assert.equal(job.permissionPolicy, 'harness');
    assert.equal(job.cwd, work);
    assert.equal(job.nativeReference.selector.kind, 'one-shot');
    assert.equal(job.timeoutMs, 1_800_000);
    if (runner === 'claude') {
      const mismatched = spawnSync(job.argv[0], job.argv.slice(1), { cwd: work, env: { ...env, HOME: join(root, 'other-home') },
        encoding: 'utf8', timeout: 5000 });
      assert.equal(mismatched.status, 78);
      assert.equal(existsSync(logged), false);
    }
    execFileSync(job.argv[0], job.argv.slice(1), { cwd: work, env });
    const argv = readFileSync(logged, 'utf8').split('\0').slice(0, -1);
    assert.equal(argv.at(-1), "Inspect; don't edit.\n\nTask:\nInspect $(bad) literally");
    assert.deepEqual(argv.slice(0, -1), runner === 'claude'
      ? ['--print', '--output-format', 'json', '--model', 'fixture-model', '--permission-prompts', 'none', '--no-session-persistence', '--']
      : ['--output-format', 'json', '--model', 'fixture-model', '--settings', '{"useG1Credits":false}', '--print-timeout', '1800s', '--print']);
  });
}

test('delegated success requires a complete native envelope, not just exit zero', () => {
  const agy = { output: '{"status":"SUCCESS","response":"marker"}', diagnostic: '', nativeExit: 0 };
  const claude = { ...agy, output: '{"type":"result","subtype":"success","is_error":false,"permission_denials":[],"result":"marker"}' };
  assert.deepEqual(readNativeJsonResult('agy', agy), { output: 'marker' });
  assert.deepEqual(readNativeJsonResult('claude', claude), { output: 'marker' });
  assert.match(readNativeJsonResult('agy', { ...agy, diagnostic: 'Permission denied for shell' }).error!, /denied/);
  assert.match(readNativeJsonResult('agy', { ...agy, diagnostic: 'Unrecognized notice about a native tool.' }).error!, /unclassified diagnostic/);
  assert.match(readNativeJsonResult('agy', { ...agy, output: '{"status":"SUCCESS","response":"marker","permission_denials":[{}]}' }).error!, /denied/);
  assert.match(readNativeJsonResult('claude', { ...claude, output: claude.output.replace('[]', '[{}]') }).error!, /denied/);
  for (const result of [{ ...agy, nativeExit: 1 }, { ...agy, output: 'marker' }, { ...agy, output: agy.output.replace('SUCCESS', 'FAILURE') },
    { ...agy, capture: { truncated: true } }]) assert.equal(readNativeJsonResult('agy', result).output, '');
});
