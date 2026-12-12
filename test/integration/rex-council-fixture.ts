import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function councilEvidence(route: string, task: string): string {
  const { PI_TEST_COUNCIL_CWD: cwd, PI_TEST_COUNCIL_REVISION: revision } = process.env;
  assert.ok(cwd && revision);
  assert.equal(process.cwd(), cwd);
  assert.ok(task.includes(`Read the frozen council fixture at revision ${revision}.`), `${route} did not receive the pinned revision`);
  const digest = createHash("sha256").update(readFileSync(join(cwd, "README.md"))).digest("hex");
  assert.throws(() => writeFileSync(join(cwd, `write-probe-${route}`), "", { flag: "wx" }), { code: "EROFS" });
  return `COUNCIL ${route} ${revision} ${digest} read-only`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runner, task] = process.argv.slice(2);
  assert.ok(runner === "claude" || runner === "agy");
  const evidence = councilEvidence(`native:${runner}`, task);
  console.log(JSON.stringify(runner === "claude"
    ? { type: "result", subtype: "success", is_error: false, permission_denials: [], result: evidence }
    : { status: "SUCCESS", response: evidence }));
}
