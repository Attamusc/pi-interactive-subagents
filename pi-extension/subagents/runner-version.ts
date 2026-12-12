import type { NormalizedAgentDefinition } from 'pi-agent-execution';

export type RunnerVersionRequirement = { version: string; policy: 'exact' | 'patch-floor' };

function stableVersionParts(version: string): number[] | undefined {
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) return undefined;
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}

export function resolveRunnerVersionRequirement(definition: NormalizedAgentDefinition): RunnerVersionRequirement | undefined {
  const key = 'runner-version-policy';
  const declared = Object.hasOwn(definition.metadata, key);
  if (definition.runner !== 'claude' && definition.runner !== 'agy') {
    if (declared) throw new Error('runner-version-policy requires runner: claude or agy');
    return undefined;
  }

  const policy = declared ? definition.metadata[key] : 'exact';
  if (policy !== 'exact' && policy !== 'patch-floor') throw new Error('Invalid runner-version-policy');
  const version = (definition.native ?? definition.delegated)?.runnerVersion;
  if (version === undefined || !stableVersionParts(version)) throw new Error('An explicit stable runner-version is required');
  return { version, policy };
}

export function checkRunnerVersion(runner: 'claude' | 'agy', report: string, requirement: RunnerVersionRequirement): string {
  const baseline = stableVersionParts(requirement.version);
  if (!baseline) throw new Error('An explicit stable runner-version is required');
  if (requirement.policy !== 'exact' && requirement.policy !== 'patch-floor') throw new Error('Invalid runner-version-policy');

  const output = report.trim();
  const suffix = ' (Claude Code)';
  if (runner === 'claude' && !output.endsWith(suffix)) throw new Error('Invalid claude version report');
  const version = runner === 'claude' ? output.slice(0, -suffix.length) : output;
  const observed = stableVersionParts(version);
  if (!observed) throw new Error(`Invalid ${runner} version report`);

  const compatible = requirement.policy === 'exact'
    ? version === requirement.version
    : observed[0] === baseline[0] && observed[1] === baseline[1] && observed[2] >= baseline[2];
  if (!compatible) throw new Error(`Installed ${runner} ${version} does not match runner-version ${requirement.version} (${requirement.policy})`);
  return version;
}
