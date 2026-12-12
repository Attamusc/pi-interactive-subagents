import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RexHostRef } from "../pi-extension/subagents/rex.ts";

export function fakeRexControl(dir: string) {
  const executable = join(dir, "rex-control");
  const log = join(dir, "rex-control.jsonl");
  const failure = join(dir, "rex-control-failure");
  writeFileSync(log, "");
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const [,, , , endpoint, , , ...args] = process.argv;
if (args[0] === 'whoami') {
  console.log(JSON.stringify({ endpoint, instance_id: 'fixture', api_revision: 31,
    principal: { kind: 'peer', transport: 'unix', uid: process.getuid() } }));
} else {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
  const denied = fs.existsSync(${JSON.stringify(failure)}) && fs.readFileSync(${JSON.stringify(failure)}, 'utf8');
  if (denied === args.slice(0, 2).join(' ')) process.exit(3);
  if (args[2] === 'target.resolve') {
    const [query] = JSON.parse(args[3]).queries;
    console.log(JSON.stringify({ results: [denied === 'block close'
      ? { query, status: 'resolved', target: { kind: 'session', session_id: 'session:fixture' } }
      : { query, status: 'not_found' }] }));
  } else console.log('{}');
}
`, { mode: 0o700 });
  return {
    host(block: string): RexHostRef {
      return { executable, endpoint: `unix://${join(dir, "rex.sock")}`, instance: "fixture", parent: "block:parent", session: "session:fixture", block };
    },
    fail(command: string) { writeFileSync(failure, command); },
    commands(): string[][] { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); },
  };
}
