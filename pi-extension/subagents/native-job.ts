import { lstatSync, accessSync, constants, readFileSync, realpathSync, statSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { requireTrustedNativeOrigin, type NormalizedAgentDefinition } from 'pi-agent-execution';
import { checkRunnerVersion, resolveRunnerVersionRequirement } from './runner-version.ts';
import { shellEscape } from './shell.ts';

export interface NativeCapturePaths { stdout: string; stderr: string; status: string }

export function buildNativeCaptureCommand(argv: readonly string[], paths: NativeCapturePaths, runId: string): string {
  const format = JSON.stringify({ runId, nativeExit: '%NATIVE%', captureExit: '%CAPTURE%' })
    .replace('"%NATIVE%"', '%d').replace('"%CAPTURE%"', '%d') + '\\n';
  const entryFormat = JSON.stringify({ runId, pid: '%PID%' }).replace('"%PID%"', '%d') + '\\n';
  const entryScript = `printf ${shellEscape(entryFormat)} "$$" > ${shellEscape(paths.status + '.entry.json')} || exit 66; exec "$@"`;
  return [
    'umask 077', 'set -o pipefail', 'set -o noclobber',
    `: > ${shellEscape(paths.stdout)} || exit 64`,
    `: > ${shellEscape(paths.stderr)} || exit 64`,
    `/bin/bash -c ${shellEscape(entryScript)} native-entry ${argv.map(shellEscape).join(' ')} 2>> ${shellEscape(paths.stderr)} | /usr/bin/tee -a ${shellEscape(paths.stdout)}`,
    'statuses=("${PIPESTATUS[@]}")',
    `printf ${shellEscape(format)} "${'${statuses[0]}'}" "${'${statuses[1]}'}" > ${shellEscape(paths.status)} || exit 65`,
    'if [ "${statuses[0]}" -ne 0 ]; then exit "${statuses[0]}"; fi',
    'exit "${statuses[1]}"',
  ].join('\n');
}

function readPrivateTail(path: string, limit: number) {
  const fd = openSync(path, 'r');
  try {
    const bytes = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(bytes, limit));
    const count = readSync(fd, buffer, 0, buffer.length, Math.max(0, bytes - limit));
    let offset = 0;
    while (offset < count && (buffer[offset] & 0xc0) === 0x80) offset++;
    return { text: buffer.subarray(offset, count).toString('utf8'), bytes, truncated: bytes > limit };
  } finally { closeSync(fd); }
}

export function readNativeCapture(paths: NativeCapturePaths, runId: string) {
  const status = JSON.parse(readFileSync(paths.status, 'utf8'));
  if (status.runId !== runId || ![status.nativeExit, status.captureExit].every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
    throw new Error('Uncorrelated or invalid native capture status');
  }
  if (status.captureExit !== 0) throw new Error(`Native stdout capture failed with status ${status.captureExit}`);
  return readCapturedOutput(paths, true, status.nativeExit);
}

export function readNativePartialCapture(paths: NativeCapturePaths) {
  return readCapturedOutput(paths, false, null);
}

function readCapturedOutput(paths: NativeCapturePaths, complete: boolean, nativeExit: number | null) {
  const stdout = readPrivateTail(paths.stdout, 64 * 1024);
  const stderr = readPrivateTail(paths.stderr, 8 * 1024);
  return {
    output: stdout.text, diagnostic: stderr.text, nativeExit,
    capture: { source: 'current-job-stdout' as const, path: paths.stdout, diagnosticPath: paths.stderr,
      complete, bytes: stdout.bytes, limitBytes: 64 * 1024, truncated: stdout.truncated,
      diagnosticBytes: stderr.bytes, diagnosticLimitBytes: 8 * 1024, diagnosticTruncated: stderr.truncated },
  };
}

export interface NativeEntryProof { state: 'alive' | 'absent' | 'unconfirmed'; pid?: number; reason?: string }

export function probeNativeEntry(paths: NativeCapturePaths, runId: string, probe: (pid: number, signal: 0) => void = process.kill): NativeEntryProof {
  let pid: number;
  try {
    const record = JSON.parse(readFileSync(paths.status + '.entry.json', 'utf8'));
    if (record.runId !== runId || !Number.isSafeInteger(record.pid) || record.pid <= 0) throw new Error('Uncorrelated native entry PID');
    pid = record.pid;
  } catch (error) { return { state: 'unconfirmed', reason: error instanceof Error ? error.message : String(error) }; }
  try { probe(pid, 0); return { state: 'alive', pid }; }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? { state: 'absent', pid }
      : { state: 'unconfirmed', pid, reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface NativeJobParams {
  name: string; task: string; interactive?: boolean; fork?: boolean;
  model?: string; thinking?: string; tools?: string;
  skills?: string; systemPrompt?: string; cwd?: string; resumeSessionId?: string;
}
export interface NativeHostContext {
  parentCwd: string; managedSessionId: string; nativeName: string;
  env: NodeJS.ProcessEnv;
  skills?: readonly import('pi-agent-execution').NativeSkillSnapshot[];
  resume?: boolean;
}

/** Deliberately narrower than Claude's general ancestor trust: only a verified Git root. */
export function hasExistingClaudeTrust(home: string, cwd: string): boolean {
  try {
    const config = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
    const projects = config?.projects;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return false;
    const accepted = (path: string) => Object.hasOwn(projects, path)
      && projects[path]?.hasTrustDialogAccepted === true;
    if (accepted(cwd)) return true;
    for (let candidate = cwd; ; candidate = dirname(candidate)) {
      let marker;
      try { marker = lstatSync(join(candidate, '.git')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      if (marker) {
        // The nearest marker is a boundary even when malformed or unsupported.
        if ((!marker.isDirectory() && !marker.isFile()) || !accepted(candidate)) return false;
        const top = execFileSync('/usr/bin/git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
          env: { HOME: home, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
          encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        return realpathSync(top) === candidate;
      }
      if (dirname(candidate) === candidate) return false;
    }
  } catch { return false; }
}

const harnessDeadlineMs = 30 * 60_000;
const readOnlyClaudeTools = ['Read', 'Glob', 'Grep'];

export function canUseClaudeReadOnlyPolicy(definition: NormalizedAgentDefinition): boolean {
  const policy = definition.native;
  return definition.runner === 'claude' && policy?.nativeTools !== undefined &&
    [...policy.nativeTools, ...policy.allow].every(tool => readOnlyClaudeTools.includes(tool)) &&
    Object.keys(policy.mcp).length === 0 && policy.permissionMode === 'dontAsk';
}

function preparePromptAndFlags(
  definition: NormalizedAgentDefinition, params: NativeJobParams, context: NativeHostContext, harness: boolean,
): { instructions: string; readOnlyFlags: string[] } {
  const overrideFields = ['tools', 'skills', 'model', 'thinking', 'systemPrompt', 'resumeSessionId'] as const;
  if (harness) {
    if (definition.tools !== undefined || definition.thinking !== undefined || definition.skills !== undefined ||
        definition.systemPrompt?.mode !== undefined || context.env.PI_DENY_TOOLS?.trim() ||
        overrideFields.some(key => params[key] !== undefined) ||
        ['workspace-trust', 'native-tools', 'native-allow', 'native-deny', 'mcp', 'permission-mode', 'deny-tools', 'spawning']
          .some(key => Object.hasOwn(definition.metadata, key))) {
      throw new Error('Harness permissions cannot honor enforced restrictions or Pi overrides');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(definition.model!)) {
      throw new Error('Delegated jobs require a native model ID');
    }
    return { instructions: [definition.systemPrompt?.text, 'Task:\n' + params.task].filter(Boolean).join('\n\n'), readOnlyFlags: [] };
  }

  const policy = definition.native!;
  if (overrideFields.some(key => params[key]?.trim())) throw new Error('Native jobs do not accept Pi overrides; select a trusted native definition');
  if (definition.tools !== undefined || definition.metadata['deny-tools'] !== undefined || definition.metadata.spawning !== undefined) {
    throw new Error('Native jobs cannot enforce Pi tools/deny-tools/spawning controls; use native-allow/native-deny');
  }
  if ((definition.skills ?? []).some((name, index) => context.skills?.[index]?.name !== name) ||
      (context.skills?.length ?? 0) !== (definition.skills?.length ?? 0)) {
    throw new Error('Native selected skills require trusted host skill bindings');
  }
  if (policy.workspaceTrust !== 'existing') throw new Error('Claude requires verified existing workspace trust');
  if (definition.systemPrompt?.mode) throw new Error('Claude native jobs do not accept Pi system-prompt modes');
  if (definition.thinking && !['low', 'medium', 'high', 'xhigh', 'max'].includes(definition.thinking)) throw new Error('Unsupported Claude effort');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(context.nativeName)) {
    throw new Error('Claude requires a host-owned UUID');
  }
  for (const rule of policy.deny) {
    const builtin = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'Agent']
      .some(tool => rule === tool || (rule.startsWith(tool + '(') && rule.endsWith(')')));
    if (!builtin) throw new Error('Unsupported Claude native permission rule: ' + rule);
  }
  const instructions = [definition.systemPrompt?.text,
    ...(context.skills ?? []).map(skill => 'Skill: ' + skill.name + '\nBase directory: ' + skill.baseDir + '\n' + skill.body)]
    .filter(Boolean).join('\n\n');
  return { instructions, readOnlyFlags: [
    '--disable-slash-commands', '--setting-sources', '',
    '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true }),
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--model', definition.model!, ...(definition.thinking ? ['--effort', definition.thinking] : []),
    '--tools', policy.nativeTools!.join(','), '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    ...policy.allow.flatMap(value => ['--allowedTools', value]), ...policy.deny.flatMap(value => ['--disallowedTools', value]),
    '--system-prompt-snapshot', 'off', ...(instructions ? ['--append-system-prompt', instructions] : []),
    '--session-id', context.nativeName, '--', params.task,
  ] };
}

/** Prepare a single Rex job. Permission policy and CLI compatibility are separate checks. */
export function prepareNativeJob(definition: NormalizedAgentDefinition, params: NativeJobParams, context: NativeHostContext) {
  requireTrustedNativeOrigin(definition.origin);
  const runner = definition.runner;
  const harness = definition.delegated !== undefined;
  if (runner !== 'claude' && runner !== 'agy') throw new Error('Unsupported Rex native runner');
  if (harness && definition.native) throw new Error('Native jobs require a single permission policy');
  if (!harness && !canUseClaudeReadOnlyPolicy(definition)) {
    throw new Error('Rex requires a restricted Claude policy: Read/Glob/Grep only, dontAsk, no MCP');
  }
  if (context.resume) throw new Error('Native resume is unsupported');
  if (definition.metadata['auto-exit'] !== true || (params.interactive ?? definition.metadata.interactive ?? false) !== false ||
      (harness && definition.metadata.interactive !== false)) {
    throw new Error('Native jobs require auto-exit: true and interactive: false');
  }
  if (params.fork || (definition.metadata['session-mode'] !== undefined && definition.metadata['session-mode'] !== 'new')) {
    throw new Error('Native jobs support new sessions only; fork and lineage modes require Pi');
  }
  const model = definition.model;
  if (!model || model.includes('/')) throw new Error('Native jobs require a native model name');
  const { instructions, readOnlyFlags } = preparePromptAndFlags(definition, params, context, harness);
  const promptBytes = harness ? instructions : instructions + params.task;
  if (Buffer.byteLength(promptBytes) > 60 * 1024 || promptBytes.includes('\0')) {
    throw new Error('Native prompt exceeds 60 KiB or contains NUL; instructions were not truncated');
  }
  const requirement = resolveRunnerVersionRequirement(definition);
  if (!requirement) throw new Error('Native jobs require a runner-version');
  const cwd = realpathSync(resolve(context.parentCwd, params.cwd?.trim() || definition.cwd || '.'));
  if (!statSync(cwd).isDirectory()) throw new Error('Native cwd must be an existing directory');
  const home = context.env.HOME || homedir();
  if (runner === 'claude') {
    if (context.env.CLAUDE_CONFIG_DIR || context.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST) {
      throw new Error('Unsupported Claude trust-store or persisted-trust override');
    }
    if (!hasExistingClaudeTrust(home, cwd)) {
      throw new Error('Claude print mode requires an existing trusted workspace (canonical cwd or verified repository root); trust was not changed');
    }
  }
  const executable = (context.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, runner)).find(path => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
  if (!executable) throw new Error(runner + ' is not installed on the host PATH; no installation was attempted');
  // Use the same absolute entrypoint for preflight and launch, including argv[0]-dispatched shims.
  realpathSync(executable);
  const env = { ...context.env, HOME: home, ...(runner === 'claude' && { DISABLE_AUTOUPDATER: '1' }),
    ...(!harness && { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }) };
  let report: string;
  try {
    report = execFileSync(executable, ['--version'], { env, ...(harness && { cwd }), encoding: 'utf8',
      timeout: harness ? 5000 : 10_000, maxBuffer: 16 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('Could not read the installed ' + runner + ' version');
  }
  checkRunnerVersion(runner, report, requirement);

  const argv = runner === 'claude' ? [
    '/bin/bash', '--noprofile', '--norc', '-c',
    'if [[ ( "$1" == harness && "$HOME" != "$2" ) || -n "${CLAUDE_CONFIG_DIR:-}" || -n "${CLAUDE_CODE_IGNORE_PERSISTED_TRUST:-}" ]]; then printf "%s\\n" "Unsupported Claude runtime trust override" >&2; exit 78; fi\nshift 2; exec "$@"',
    'native-claude', harness ? 'harness' : 'read-only', home, '/usr/bin/env', 'HOME=' + home, 'DISABLE_AUTOUPDATER=1',
    ...(harness ? [] : ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS=1',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1', 'ENABLE_CLAUDEAI_MCP_SERVERS=false']),
    executable, '--print', '--output-format', harness ? 'json' : 'text',
    ...(harness
      ? ['--model', model, '--permission-prompts', 'none', '--no-session-persistence', '--', instructions]
      : readOnlyFlags),
  ] : [
    executable, '--output-format', 'json', '--model', model, '--settings', '{"useG1Credits":false}',
    '--print-timeout', String(harnessDeadlineMs / 1000) + 's', '--print', instructions,
  ];
  return {
    argv, cwd, permissionPolicy: harness ? 'harness' as const : 'read-only' as const,
    timeoutMs: harness ? harnessDeadlineMs : undefined,
    nativeReference: {
      runner,
      selector: harness ? { kind: 'one-shot' as const, value: context.managedSessionId }
        : { kind: 'uuid' as const, value: context.nativeName },
      managedSessionId: context.managedSessionId, cwd,
    },
  };
}

type CapturedResult = { output: string; diagnostic: string; nativeExit: number | null; capture?: { truncated?: boolean; diagnosticTruncated?: boolean } };

export function readNativeJsonResult(runner: 'claude' | 'agy', captured: CapturedResult): { output: string; error?: string } {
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
