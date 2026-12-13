---
name: run-integration-tests
description: Run the integration test suite and verify all sessions end-to-end. Use when asked to "run integration tests", "run e2e tests", "test before release", "verify integration", "run the full test suite", "check everything works".
---

# Run Integration Tests

Run from the repository root with dependencies already available and Node.js with built-in TypeScript stripping (Node 22.18+). Use the working tree under test, not an installed extension. Do not install or activate anything, use interactive trust prompts, or substitute a live model account for a fixture.

## Deterministic suite

```bash
npm test
npm run test:integration
```

Use the serial integration script as written. Report counts and skips separately: a skipped opt-in test is not evidence of the corresponding runtime path.

## Local Rex fixture

Use absolute paths to the Pi binary under test and a Rex CLI with API 31 or later. The test starts and stops its own disposable same-user Rex server; it does not require a parent `REX_BLOCK`. It uses an offline Pi provider, fake native binaries, and a synthetic local ACP worker.

```bash
PI_TEST_REX_LIVE=1 \
PI_TEST_PI_BIN=/absolute/path/to/pi \
PI_SUBAGENT_REX_BIN=/absolute/path/to/rex \
node --test test/integration/rex-live.test.ts
```

Add `PI_TEST_REX_DELEGATED_DEADLINE=1` to verify the actual native harness deadline and removal. Add `PI_TEST_REX_COUNCIL=1` to run the Linux multi-runner fixture with `/usr/bin/bwrap`, available user namespaces and a Git checkout of the fixture revision. It calls the dispatcher directly without loading a skill, and checks distinct routes, a common frozen snapshot and a rejected write. It does not certify live provider access or production confinement.

## Managed remote ACP fixture

Run only against an approved disposable remote Rex session, with Node, the matching relay and the synthetic `test/integration/rex-acp-peer.ts` staged on the worker. Configure a private mode-`0600` `managed-remote` profile using the [README's ACP format](../../../README.md#headless-acp-profiles). No enclosing local Rex terminal is required. Do not provision, alter or substitute a remote target as part of running the test.

```bash
PI_TEST_REMOTE_ACP_CONFIG=/absolute/path/to/private-fixture-config.json \
node --test test/integration/rex-remote-live.test.ts
```

## Report evidence

Record the exact commands, exit status, test counts, skips and unavailable prerequisites. For the local run, use the fixture assertions for Pi placement and lifecycle, native result and denial handling, and managed local ACP. For remote ACP, distinguish the correlated launch receipt, protocol session closure, Rex worker exit and forward removal. If any cleanup is unconfirmed, report the fixture diagnostics and retain the known receipt; do not guess a block or replay the task. Inspect only artifacts from the disposable run, not existing Pi session history.
