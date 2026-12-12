import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedAgentDefinition } from 'pi-agent-execution';
import { prepareNativeJob } from '../pi-extension/subagents/native-job.ts';

const policy = { runnerVersion: '2.1.325', workspaceTrust: 'existing' as const,
  nativeTools: ['Read', 'Glob', 'Grep'], permissionMode: 'dontAsk' as const, allow: ['Read'], deny: [], mcp: {} };
const definition: NormalizedAgentDefinition = { name: 'review', runner: 'claude', model: 'sonnet',
  origin: { kind: 'global-user', canonicalPath: '/absent/review.md', canonicalRoot: '/absent' },
  metadata: { 'auto-exit': true, interactive: false }, native: policy };
const params = { name: 'review', task: 'Review the change.' };
const context = { parentCwd: '/absent', managedSessionId: 'managed-1',
  nativeName: 'a1234567-1234-4567-8123-123456789abc', env: { PATH: '' } };

test('retired native runner and broader Claude policies fail before workspace or executable lookup', () => {
  assert.throws(() => prepareNativeJob({ ...definition, runner: 'copilot' }, params, context), /unsupported Rex native runner/i);
  for (const native of [
    { ...policy, nativeTools: ['Read', 'Edit'] },
    { ...policy, permissionMode: 'manual' as const },
    { ...policy, allow: ['mcp__tasks__todo'] },
    { ...policy, mcp: { tasks: { command: 'not-run', args: [] } } },
  ]) assert.throws(() => prepareNativeJob({ ...definition, native }, params, context), /restricted Claude policy/);
});

test('restricted Claude rejects resume, lineage, interactive mode and Pi tool controls before lookup', () => {
  assert.throws(() => prepareNativeJob(definition, params, { ...context, resume: true }), /resume is unsupported/);
  assert.throws(() => prepareNativeJob(definition, { ...params, fork: true }, context), /fork and lineage/);
  assert.throws(() => prepareNativeJob(definition, { ...params, interactive: true }, context), /interactive: false/);
  assert.throws(() => prepareNativeJob({ ...definition, tools: ['read'] }, params, context), /Pi tools/);
});
