import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";

const connection = new AgentSideConnection(() => ({
  async initialize() { return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }; },
  async newSession({ cwd }) {
    assert.equal(cwd, process.cwd());
    return { sessionId: "managed-rex-acp" };
  },
  async prompt({ sessionId, prompt }) {
    assert.equal(sessionId, "managed-rex-acp");
    assert.deepEqual(prompt, [{ type: "text", text: "Return one managed ACP marker." }]);
    await connection.sessionUpdate({ sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Managed ACP worker marker" },
    } });
    return { stopReason: "end_turn" };
  },
  async authenticate() {}, async cancel() {}, async closeSession() { return {}; },
}), ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>));
