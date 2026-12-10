import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { requireTrustedNativeOrigin, type NormalizedAgentDefinition } from 'pi-agent-execution';
import { hasExistingClaudeTrust, type NativeHostContext, type NativeJobParams } from './native-job.ts';

const claudeTimeoutMs = 5 * 60_000;
const agyTimeoutMs = 60_000;

export function prepareDelegatedJob(definition: NormalizedAgentDefinition, params: NativeJobParams, context: NativeHostContext) {
  requireTrustedNativeOrigin(definition.origin);
  const runner = definition.runner;
  const policy = definition.delegated;
  if ((runner !== 'claude' && runner !== 'agy') || !policy || definition.native ||
      definition.metadata.interactive !== false || definition.metadata['auto-exit'] !== true ||
      (definition.metadata['session-mode'] !== undefined && definition.metadata['session-mode'] !== 'new') ||
      context.resume || params.fork || params.interactive) throw new Error('Harness permissions require a trusted one-shot delegated job');
  if (definition.tools !== undefined || definition.thinking !== undefined || definition.skills !== undefined || definition.systemPrompt?.mode !== undefined ||
      context.env.PI_DENY_TOOLS?.trim() ||
      ['tools', 'thinking', 'skills', 'systemPrompt', 'model', 'resumeSessionId'].some(key => params[key as keyof NativeJobParams] !== undefined) ||
      ['workspace-trust', 'native-tools', 'native-allow', 'native-deny', 'mcp', 'permission-mode', 'deny-tools', 'spawning'].some(key => Object.hasOwn(definition.metadata, key))) {
    throw new Error('Harness permissions cannot honor enforced restrictions or Pi overrides');
  }
  if (!definition.model || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(definition.model) || !/^\d+\.\d+\.\d+$/.test(policy.runnerVersion)) {
    throw new Error('Delegated jobs require a native model ID and pinned runner-version');
  }
  const prompt = [definition.systemPrompt?.text, `Task:\n${params.task}`].filter(Boolean).join('\n\n');
  if (Buffer.byteLength(prompt) > 60 * 1024 || prompt.includes('\0')) throw new Error('Delegated job prompt exceeds 60 KiB or contains NUL');
  const cwd = realpathSync(resolve(context.parentCwd, params.cwd?.trim() || definition.cwd || '.'));
  if (!statSync(cwd).isDirectory()) throw new Error('Delegated cwd must be an existing directory');
  const home = context.env.HOME || homedir();
  if (runner === 'claude' && (context.env.CLAUDE_CONFIG_DIR || context.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST || !hasExistingClaudeTrust(home, cwd))) {
    throw new Error('Claude delegation requires existing workspace trust in its default trust store');
  }
  const executable = (context.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, runner)).find(path => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
  if (!executable) throw new Error(`${runner} is not installed on the host PATH`);
  const binary = realpathSync(executable);
  const env = { ...context.env, HOME: home, ...(runner === 'claude' ? { DISABLE_AUTOUPDATER: '1' } : {}) };
  const version = execFileSync(binary, ['--version'], { env, cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const expected = runner === 'claude' ? `${policy.runnerVersion} (Claude Code)` : policy.runnerVersion;
  if (version !== expected) throw new Error(`Installed ${runner} does not match runner-version ${policy.runnerVersion}`);
  const timeoutMs = runner === 'claude' ? claudeTimeoutMs : agyTimeoutMs;
  const argv = runner === 'claude' ? [
    '/bin/bash', '--noprofile', '--norc', '-c',
    'if [[ "$HOME" != "$1" || -n "${CLAUDE_CONFIG_DIR:-}" || -n "${CLAUDE_CODE_IGNORE_PERSISTED_TRUST:-}" ]]; then printf "%s\\n" "Claude trust context changed" >&2; exit 78; fi\nshift; exec "$@"',
    'delegated-claude', home, '/usr/bin/env', 'DISABLE_AUTOUPDATER=1', binary,
    '--print', '--output-format', 'json', '--model', definition.model, '--permission-prompts', 'none', '--no-session-persistence', '--', prompt,
  ] : [
    binary, '--output-format', 'json', '--model', definition.model, '--settings', '{"useG1Credits":false}',
    '--print-timeout', `${timeoutMs / 1000}s`, '--print', prompt,
  ];
  return {
    argv, cwd, delegated: true as const, timeoutMs,
    nativeReference: { runner, selector: { kind: 'one-shot' as const, value: context.managedSessionId }, managedSessionId: context.managedSessionId, cwd },
  };
}

type CapturedResult = { output: string; diagnostic: string; nativeExit: number | null; capture?: { truncated?: boolean; diagnosticTruncated?: boolean } };

export function readDelegatedResult(runner: 'claude' | 'agy', captured: CapturedResult): { output: string; error?: string } {
  if (captured.capture?.truncated || captured.capture?.diagnosticTruncated) return { output: '', error: 'Delegated output exceeded its capture limit' };
  const denied = /\b(permission denied|permission.{0,40}(?:denied|rejected|not granted|requires approval)|soft[- ]denied|approval.{0,40}(?:required|unavailable|denied))\b/i.test(captured.diagnostic);
  if (denied) return { output: '', error: 'The receiving harness denied a permission request' };
  if (captured.nativeExit !== 0) return { output: '', error: 'The receiving harness did not exit successfully' };
  // AGY documents soft denials on stderr but does not publish a stable diagnostic grammar.
  if (runner === 'agy' && captured.diagnostic.trim()) return { output: '', error: 'AGY reported an unclassified diagnostic; private capture retained' };
  let result: Record<string, unknown>;
  try {
    const parsed = JSON.parse(captured.output);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Expected a result object');
    result = parsed;
  } catch { return { output: '', error: 'The receiving harness did not return a complete JSON result' }; }
  if (Array.isArray(result.permission_denials) && result.permission_denials.length) {
    return { output: '', error: 'The receiving harness denied a permission request' };
  }
  const output = runner === 'claude'
    ? (result?.type === 'result' && result.subtype === 'success' && result.is_error === false && Array.isArray(result.permission_denials) ? result.result : undefined)
    : (result?.status === 'SUCCESS' ? result.response : undefined);
  return typeof output === 'string' && output.trim()
    ? { output } : { output: '', error: 'The receiving harness did not report a successful response' };
}
