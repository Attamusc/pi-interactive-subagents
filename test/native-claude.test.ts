import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildNativeCaptureCommand, prepareNativeJob, readNativeCapture, probeNativeEntry } from '../pi-extension/subagents/native-job.ts';

test('Claude native jobs use the restricted policy, existing trust and a new UUID', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-claude-')));
  try {
    const bin = join(root, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf "2.1.325 (Claude Code)\\n"\n', { mode: 0o700 });
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
    const definition: any = { name: 'review', runner: 'claude', model: 'sonnet', thinking: 'low',
      origin: { kind: 'global-user', canonicalPath: join(root, 'review.md'), canonicalRoot: root },
      systemPrompt: { text: 'Read only. Do not edit.' }, metadata: { 'auto-exit': true, interactive: false },
      native: { runnerVersion: '2.1.325', workspaceTrust: 'existing', nativeTools: ['Read', 'Glob', 'Grep'],
        permissionMode: 'dontAsk', allow: ['Read'], deny: ['Edit', 'Write', 'Bash', 'Agent'], mcp: {} } };
    const params = { name: 'review', task: 'Review the change.' };
    const context = { parentCwd: root, managedSessionId: 'actor', nativeName: 'a1234567-1234-4567-8123-123456789abc', env: { HOME: root, PATH: bin } };
    const job = prepareNativeJob(definition, params, context);
    assert.equal(job.nativeReference.runner, 'claude');
    assert.equal(job.permissionPolicy, 'read-only');
    assert.equal(job.nativeReference.selector.kind, 'uuid');
    assert.equal(job.argv[job.argv.indexOf('--session-id') + 1], context.nativeName);
    assert.equal(job.argv.includes('--resume'), false);
    assert.equal(job.argv[job.argv.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(job.argv[job.argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(job.argv[job.argv.indexOf('--permission-prompts') + 1], 'none');
    assert.equal(job.argv[job.argv.indexOf('--setting-sources') + 1], '');
    assert.ok(job.argv.includes('--strict-mcp-config'));
    assert.equal(job.argv[job.argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
    assert.ok(job.argv.includes('CLAUDE_CODE_DISABLE_CLAUDE_MDS=1'));
    assert.deepEqual(JSON.parse(job.argv[job.argv.indexOf('--settings') + 1]), { disableAllHooks: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true });
    assert.ok(!job.argv.some(arg => arg.includes('skip-permissions')));
    assert.deepEqual(job.argv.flatMap((arg, i) => arg === '--disallowedTools' ? [job.argv[i + 1]] : []), ['Edit', 'Write', 'Bash', 'Agent']);
    assert.equal(job.argv[job.argv.indexOf('--system-prompt-snapshot') + 1], 'off');
    assert.equal(job.argv[job.argv.indexOf('--append-system-prompt') + 1], 'Read only. Do not edit.');
    for (const key of ['tools', 'skills', 'model', 'thinking', 'systemPrompt', 'resumeSessionId']) {
      assert.throws(() => prepareNativeJob(definition, { ...params, [key]: 'override' }, context), /overrides/);
    }
    assert.throws(() => prepareNativeJob({ ...definition, origin: undefined }, params, context), /origin|trusted/i);
    assert.throws(() => prepareNativeJob({ ...definition, native: { ...definition.native, runnerVersion: '2.1.324' } }, params, context), /runner-version/);
    assert.throws(() => prepareNativeJob({ ...definition, native: { ...definition.native, workspaceTrust: 'session' } }, params, context), /existing workspace trust/);
    assert.throws(() => prepareNativeJob(definition, params, { ...context, nativeName: 'name' }), /UUID/);
    assert.throws(() => prepareNativeJob({ ...definition, skills: ['large'] }, params, {
      ...context, skills: [{ name: 'large', baseDir: root, body: 'x'.repeat(61 * 1024) }],
    }), /60 KiB/);
    assert.throws(() => prepareNativeJob({ ...definition, systemPrompt: { mode: 'replace', text: 'Not materializable' } }, params, context), /system-prompt mode/);
    for (const key of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_IGNORE_PERSISTED_TRUST']) assert.throws(() => prepareNativeJob(definition, params, { ...context, env: { ...context.env, [key]: 'override' } }), /trust.*override/);
    assert.ok(job.argv.includes(`HOME=${root}`));
    for (const key of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_IGNORE_PERSISTED_TRUST']) {
      const runtime = spawnSync(job.argv[0], job.argv.slice(1), { env: { HOME: root, PATH: bin, [key]: '/trust-override' }, encoding: 'utf8', timeout: 5000 });
      assert.equal(runtime.status, 78);
      assert.equal(runtime.stdout, '');
      assert.match(runtime.stderr, /Unsupported Claude runtime trust override/);
    }
    for (const HOME of [root, join(root, 'other-home')]) {
      const runtime = spawnSync(job.argv[0], job.argv.slice(1), { env: { HOME, PATH: bin }, encoding: 'utf8', timeout: 5000 });
      assert.equal(runtime.status, 0);
      assert.equal(runtime.stdout.trim(), '2.1.325 (Claude Code)');
    }
    const capture = { stdout: join(root, 'guard.stdout'), stderr: join(root, 'guard.stderr'), status: join(root, 'guard.status') };
    const captured = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', buildNativeCaptureCommand(job.argv, capture, 'claude-guard')], {
      env: { HOME: root, PATH: bin, CLAUDE_CONFIG_DIR: '/trust-override' }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(captured.status, 78);
    const result = readNativeCapture(capture, 'claude-guard');
    assert.equal(result.nativeExit, 78);
    assert.equal(result.output, '');
    assert.match(result.diagnostic, /Unsupported Claude runtime trust override/);
    assert.equal(probeNativeEntry(capture, 'claude-guard').state, 'absent');
    const repo = join(root, 'repo'); mkdirSync(repo);
    assert.equal(spawnSync('/usr/bin/git', ['init', repo]).status, 0);
    const child = join(repo, 'src'); mkdirSync(child);
    const store = join(root, '.claude.json');
    const persisted = JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } });
    writeFileSync(store, persisted);
    assert.equal(prepareNativeJob(definition, { ...params, cwd: child }, context).cwd, child);
    assert.equal(readFileSync(store, 'utf8'), persisted);
    const nested = join(child, 'nested'); mkdirSync(nested);
    assert.equal(spawnSync('/usr/bin/git', ['init', nested]).status, 0);
    const nestedChild = join(nested, 'src'); mkdirSync(nestedChild);
    for (const cwd of [nested, nestedChild]) assert.throws(() => prepareNativeJob(definition, { ...params, cwd }, context), /existing trusted workspace/);
    const worktree = join(child, 'worktree'); mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /missing/worktree\n');
    assert.throws(() => prepareNativeJob(definition, { ...params, cwd: worktree }, context), /existing trusted workspace/);
    const linked = join(child, 'linked-worktree');
    assert.equal(spawnSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']).status, 0);
    assert.equal(spawnSync('/usr/bin/git', ['-C', repo, 'worktree', 'add', '-b', 'fixture', linked]).status, 0);
    const linkedChild = join(linked, 'src'); mkdirSync(linkedChild);
    assert.throws(() => prepareNativeJob(definition, { ...params, cwd: linkedChild }, context), /existing trusted workspace/);
    writeFileSync(store, JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true }, [linked]: { hasTrustDialogAccepted: true } } }));
    assert.equal(prepareNativeJob(definition, { ...params, cwd: linkedChild }, context).cwd, linkedChild);
    writeFileSync(store, persisted);
    const outside = join(root, 'outside'); mkdirSync(outside);
    symlinkSync(outside, join(child, 'escape'));
    assert.throws(() => prepareNativeJob(definition, { ...params, cwd: join(child, 'escape') }, context), /existing trusted workspace/);
    writeFileSync(store, JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
    assert.throws(() => prepareNativeJob(definition, { ...params, cwd: outside }, context), /existing trusted workspace/, 'non-repository ancestor trust is not inferred');
    assert.throws(() => prepareNativeJob(definition, { ...params, cwd: child }, context), /existing trusted workspace/, 'trust above repository boundary is not inferred');
    for (const malformed of ['{', 'null', '[]', '{"projects":[]}', JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: 'true' } } })]) {
      writeFileSync(store, malformed);
      assert.throws(() => prepareNativeJob(definition, { ...params, cwd: child }, context), /existing trusted workspace/);
    }
    writeFileSync(join(root, '.claude.json'), '{}');
    assert.throws(() => prepareNativeJob(definition, params, context), /existing trusted workspace/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
