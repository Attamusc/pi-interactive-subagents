# One-shot Claude jobs on Rex

Use a trusted global-user or installed-package agent definition on local Rex (API 31 or later). Start Pi inside the Rex terminal so it inherits `REX_BLOCK`. Stage profiles outside discovery until approved. The installed Claude CLI must match the exact `runner-version`; the extension neither installs nor updates the CLI.

## Restricted permissions

The enforced route supports only `Read`, `Glob`, and `Grep` in `native-tools` and `native-allow`, `permission-mode: dontAsk`, and no MCP. For example:

```yaml
---
name: claude-review
runner: claude
runner-version: 2.1.325
workspace-trust: existing
model: sonnet
thinking: low
auto-exit: true
interactive: false
native-tools: [Read, Glob, Grep]
permission-mode: dontAsk
native-allow: [Read, Glob, Grep]
native-deny: [Edit, Write, Bash, Agent]
---
Review the requested change and report findings.
```

These are unattended jobs: permission prompts are disabled, not approved. The restricted route disables ambient settings sources and slash commands, suppresses hooks, memory and connector loading, and supplies strict empty MCP configuration. Trusted host skill content can be included in the instructions. CLI permissions are not an OS sandbox or proof against managed policy, built-in behavior or descendant processes.

## Harness permissions

A separate one-shot profile can set `permission-policy: harness` and omit the enforced tool, permission and MCP fields. Claude then retains its configured native permissions, tools, MCP servers, plugins and hooks. The role body is guidance, not a write barrier. See [Delegation with harness permissions](../README.md#delegation-with-harness-permissions) for the 60-second deadline and result checks, which apply to this route.

## Trust and lifecycle

Both routes require saved Claude trust for the canonical working directory or its nearest verified Git repository root in the current HOME's `.claude.json`. Trust above a nested repository or worktree does not carry over. Alternate Claude configuration directories or persisted-trust overrides fail closed. The extension does not sign in, write trust entries or accept prompts.

Use `subagent_terminate` to request a hard stop. Rex block removal alone is not process exit evidence; missing exit or capture evidence prevents a successful completion. Native fork and managed native resume are not supported; `subagent_resume` is for Pi sessions only.

The [Rex integration fixture](../test/integration/rex-live.test.ts) covers both routes with a disposable Rex server and fake Claude executables. It does not verify live account authorization or a production sandbox.
