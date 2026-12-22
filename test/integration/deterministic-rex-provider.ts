import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { appendFileSync, existsSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { councilEvidence } from "./rex-council-fixture.ts";

export default function (pi) {
  const root = process.env.PI_CODING_AGENT_DIR!;
  const owner = process.env.PI_SUBAGENT_NAME ?? "root";
  const record = (data) => appendFileSync(join(root, "events.jsonl"), JSON.stringify({ owner, pid: process.pid, ...data }) + "\n");
  let first = true;
  pi.registerTool({ name: "fixture_question", label: "Fixture question", description: "Open the offline question picker", parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      record({ event: "question" });
      await ctx.ui.select("Offline fixture question", ["Continue"]);
      return { content: [{ type: "text", text: "Question closed" }] };
    },
  });
  pi.on("session_start", (_event, ctx) => record({ event: "start", block: process.env.REX_BLOCK, hasEndpoint: !!process.env.REX_SERVER, muxOverridePresent: !!process.env.PI_SUBAGENT_MUX, session: ctx.sessionManager.getSessionFile() }));
  pi.on("agent_settled", (_event, ctx) => {
    record({ event: "settled", results: ctx.sessionManager.getEntries().filter(e => e.type === "custom_message" && e.customType === "subagent_result").map(e => ({ ...e.details, rendered: e.content })) });
  });
  pi.on("tool_result", event => {
    if (owner === "root") record({ event: "tool", tool: event.toolName, details: event.details });
  });
  pi.registerProvider("rex-smoke", {
    name: "Offline Rex fixture", api: "openai-completions", baseUrl: "http://127.0.0.1/unused", apiKey: "fixture-only",
    models: [{ id: "probe", name: "Probe", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const result = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(), stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const last = context.messages.at(-1);
      const prompt = last?.role === "user" ? (typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("")) : "";
      const callTool = (name, args, index = 0) => {
        const call = { type: "toolCall", id: `${name}-${result.timestamp}-${index}`, name, arguments: args };
        result.stopReason = "toolUse";
        result.content.push(call);
        stream.push({ type: "toolcall_start", contentIndex: index, partial: result });
        stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: result });
      };
      const speak = (text: string) => {
        result.content.push({ type: "text", text });
        stream.push({ type: "text_start", contentIndex: 0, partial: result });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: result });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: result });
      };
      const lastRequest = context.messages.findLast(message => message.role === "user");
      const request = typeof lastRequest?.content === "string" ? lastRequest.content : lastRequest?.content[0]?.text;
      queueMicrotask(async () => {
        try {
          stream.push({ type: "start", partial: result });
          if (owner === "root" && first) {
            first = false;
            result.stopReason = "toolUse";
            for (const [contentIndex, interactive] of [true, false].entries()) {
              const name = interactive ? "Visible" : "Background";
              callTool("subagent", { name, agent: "rex-smoke-leaf", task: `Return ${name}.`, interactive }, contentIndex);
            }
          } else if (owner === "root" && prompt === "fixture run native reviewer") {
            callTool("subagent", { name: "Native reviewer", agent: "rex-smoke-claude", task: "Literal $(fixture) prompt.", interactive: false });
          } else if (owner === "root" && prompt === "fixture run harness delegates") {
            for (const [index, [name, runner, task]] of [
              ["Delegated claude", "claude", "Literal $(fixture) prompt."],
              ["Delegated agy", "agy", "Return the delegation marker."],
              ["Delegated denied", "agy", "Run the denial fixture."],
            ].entries()) callTool("subagent", { name, agent: `rex-smoke-delegated-${runner}`, task, interactive: false }, index);
          } else if (owner === "root" && prompt === "fixture query capabilities") {
            callTool("subagent_capabilities", {});
          } else if (owner === "root" && ["fixture run council", "fixture run council duplicate"].includes(prompt)) {
            callTool("subagent_capabilities", {});
          } else if (owner === "root" && last?.role === "toolResult" && last.toolName === "subagent_capabilities" &&
              (request === "fixture run council" || request === "fixture run council duplicate")) {
            const targets = ["rex-smoke-leaf", "rex-smoke-delegated-claude", request.endsWith("duplicate") ?
              "rex-smoke-claude" : "rex-smoke-delegated-agy"].map(agent =>
                last.details?.targets?.find(target => target.id === `agent:${agent}`));
            if (targets.some(target => target?.status !== "preflight_required" || !target.providerRoute) ||
                new Set(targets.map(target => target?.providerRoute)).size !== 3) {
              record({ event: "council-blocked" });
              speak("Council blocked: three distinct configured routes required.");
            } else {
              for (const [index, target] of targets.entries()) {
                callTool("subagent", { ...target.dispatch, name: `Council ${target.runner}`, interactive: false,
                  cwd: process.env.PI_TEST_COUNCIL_CWD, task: `Read the frozen council fixture at revision ${process.env.PI_TEST_COUNCIL_REVISION}.` }, index);
              }
            }
          } else if (owner === "Council pi") {
            speak(councilEvidence("pi:rex-smoke", prompt));
          } else if (owner === "root" && prompt === "fixture run managed acp") {
            callTool("subagent", { name: "Managed ACP", acpProfile: "managed-fixture", task: "Return one managed ACP marker." });
          } else if (owner === "root" && prompt === "fixture run delegated deadline") {
            // Fire only the expected job timer early, without a production timeout override.
            const timeout = AbortSignal.timeout;
            AbortSignal.timeout = (ms) => {
              if (ms !== 1_800_000) return timeout(ms);
              AbortSignal.timeout = timeout;
              record({ event: "deadline-armed", timeoutMs: ms });
              return timeout(1000);
            };
            callTool("subagent", { name: "Deadline AGY", agent: "rex-smoke-delegated-agy", task: "Run the deadline fixture.", interactive: false });
          } else if (owner === "root" && prompt === "fixture spawn retained") {
            callTool("subagent", { name: "Retained", agent: "rex-smoke-retained", task: "Return initial marker.", interactive: true });
          } else if (owner === "root" && prompt === "fixture interrupt retained") {
            callTool("subagent_interrupt", { name: "Retained" });
          } else if (owner === "root" && prompt === "fixture terminate retained") {
            callTool("subagent_terminate", { name: "Retained" });
          } else if (owner === "root" && prompt === "fixture resume retained") {
            const started = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
              .find(entry => entry.owner === "Retained" && entry.event === "start");
            callTool("subagent_resume", { name: "Retained", sessionPath: started.session, autoExit: false, message: "Return retained marker." });
          } else if (owner === "Retained" && prompt === "fixture question") {
            callTool("fixture_question", {});
          } else if (owner === "Retained" && prompt === "fixture user takeover") {
            record({ event: "takeover" });
            await new Promise<void>(resolve => {
              const signal = options.signal;
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            });
            record({ event: "interrupted" });
            result.stopReason = "aborted";
            result.errorMessage = "Request was aborted";
            stream.push({ type: "error", reason: "aborted", error: result });
            stream.end(result);
            return;
          } else {
            if (owner === "Visible" || owner === "Background") await new Promise<void>((resolve, reject) => {
              const watcher = watch(root, check);
              const timer = setTimeout(() => { watcher.close(); reject(new Error("Offline fixture release timed out")); }, 18000);
              function check() {
                if (!existsSync(join(root, "release"))) return;
                clearTimeout(timer);
                watcher.close();
                resolve();
              }
              // Install the watcher first so a release just after the check cannot be missed.
              check();
            });
            if (owner === "Background") callTool("subagent_done", { summary: "REX_RESULT_Background" });
            else speak(owner === "root" ? "parent ready" : `REX_RESULT_${owner}`);
          }
          stream.push({ type: "done", reason: result.stopReason, message: result });
        } catch (error) {
          result.stopReason = "error";
          result.errorMessage = String(error);
          stream.push({ type: "error", reason: "error", error: result });
        }
        stream.end(result);
      });
      return stream;
    },
  });
}
