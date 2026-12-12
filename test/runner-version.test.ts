import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAgentDefinition } from 'pi-agent-execution';
import { checkRunnerVersion, resolveRunnerVersionRequirement } from '../pi-extension/subagents/runner-version.ts';

function definition(frontmatter: string) {
  const path = '/fixture/agents/review.md';
  const parsed = parseAgentDefinition({
    path,
    origin: { kind: 'global-user', canonicalRoot: '/fixture/agents', canonicalPath: path },
    content: `---\nname: review\nauto-exit: true\ninteractive: false\n${frontmatter}\n---\nReview the changes.`,
  }, { requiredFields: ['name'] });
  if (!parsed.ok) assert.fail(JSON.stringify(parsed));
  return parsed.definition;
}

const claude = 'runner: claude\nrunner-version: 2.1.325\nworkspace-trust: existing\nnative-allow: [Read]\nnative-tools: [Read]\npermission-mode: manual';
const agy = 'runner: agy\nrunner-version: 1.5.25\npermission-policy: harness\nmodel: fixture-model';

test('trusted Claude and AGY roles can opt into a same-minor patch floor', () => {
  for (const [runner, role, baseline, installed, suffix, rejected] of [
    ['claude', claude, '2.1.325', '2.1.346', ' (Claude Code)', ['2.1.324', '2.2.346', '3.1.346']],
    ['agy', agy, '1.5.25', '1.5.30', '', ['1.5.24', '1.6.30', '2.5.30']],
  ] as const) {
    const requirement = resolveRunnerVersionRequirement(definition(`${role}\nrunner-version-policy: patch-floor`))!;
    assert.deepEqual(requirement, { version: baseline, policy: 'patch-floor' });
    assert.equal(checkRunnerVersion(runner, `${installed}${suffix}\n`, requirement), installed);
    assert.equal(checkRunnerVersion(runner, `${baseline}${suffix}`, requirement), baseline);
    for (const version of rejected) {
      assert.throws(() => checkRunnerVersion(runner, `${version}${suffix}`, requirement), /does not match/);
    }
  }
});

test('omitted and explicit exact policy both require the declared version', () => {
  for (const metadata of ['', '\nrunner-version-policy: exact']) {
    const requirement = resolveRunnerVersionRequirement(definition(claude + metadata))!;
    assert.deepEqual(requirement, { version: '2.1.325', policy: 'exact' });
    assert.equal(checkRunnerVersion('claude', '2.1.325 (Claude Code)', requirement), '2.1.325');
    assert.throws(() => checkRunnerVersion('claude', '2.1.346 (Claude Code)', requirement), /does not match/);
  }
});

test('invalid metadata and unsupported runner declarations fail closed', () => {
  for (const policy of ['floating', 'null', '', '" "', 'true', 'false']) {
    assert.throws(() => resolveRunnerVersionRequirement(definition(`${agy}\nrunner-version-policy: ${policy}`)), /Invalid runner-version-policy/);
  }
  assert.equal(resolveRunnerVersionRequirement(definition('runner: pi')), undefined);
  assert.throws(() => resolveRunnerVersionRequirement(definition('runner: pi\nrunner-version-policy: patch-floor')), /requires runner/);
  assert.throws(() => resolveRunnerVersionRequirement({ ...definition(agy), delegated: undefined }), /runner-version/);
  assert.throws(() => resolveRunnerVersionRequirement(definition(claude.replace('2.1.325', '2.1.325-rc.1'))), /runner-version/);
});

test('invalid reports fail without quoting untrusted output', () => {
  const requirement = { version: '2.1.325', policy: 'patch-floor' } as const;
  for (const report of ['2.1.346', '2.1.346-rc.1 (Claude Code)', '2.1.9007199254740992 (Claude Code)', '2.1.346 (Claude Code)\nsecret']) {
    assert.throws(() => checkRunnerVersion('claude', report, requirement), { message: 'Invalid claude version report' });
  }
  assert.throws(() => checkRunnerVersion('agy', '2.1.346 (Claude Code)', requirement), /Invalid agy version report/);
});
