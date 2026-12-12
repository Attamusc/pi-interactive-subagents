import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { Duplex } from "node:stream";
import { performance } from "node:perf_hooks";
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type StopReason,
} from "@agentclientprotocol/sdk";

export interface AcpProfile { socket: string; cwd: string; timeoutMs: number }

export type AcpOutcome = {
  status: "completed" | "cancelled" | "failed" | "disconnected" | "timed_out";
  sessionId?: string;
  stopReason?: StopReason;
  sessionClosed: boolean;
  summary: string;
};

const MAX_FRAME_BYTES = 256 * 1024;
const MAX_RUN_BYTES = 4 * 1024 * 1024;
const MAX_UPDATES = 4096;
const MAX_TEXT = 16 * 1024;
const STOP_REASONS = new Set<StopReason>(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);

export function startAcpRun(profile: AcpProfile, task: string): {
  result: Promise<AcpOutcome>;
  requestCancel(): boolean;
  dispose(): void;
} {
  const { socket: path, cwd, timeoutMs } = profile;
  const deadline = performance.now() + timeoutMs;
  let socket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sessionId: string | undefined;
  let stopReason: StopReason | undefined;
  let sessionClosed = false;
  let cancelRequested = false;
  let cancelPrompt: (() => void) | undefined;
  let closing = false;
  let settled = false;
  let disconnected = false;
  let text = "";
  let truncated = false;
  let wireBytes = 0;
  let updates = 0;
  let resolveResult!: (outcome: AcpOutcome) => void;
  const result = new Promise<AcpOutcome>((resolve) => { resolveResult = resolve; });

  function finish(status: AcpOutcome["status"], message: string) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    cancelPrompt = undefined;
    socket?.destroy();
    const summary = stopReason && text ? `${text}${truncated ? "\n[Output truncated]" : ""}` : message;
    resolveResult({ status, ...(sessionId && { sessionId }), ...(stopReason && { stopReason }), sessionClosed, summary });
  }

  function expired() {
    if (settled) return true;
    if (performance.now() < deadline) return false;
    finish("timed_out", "ACP run timed out; remote stop or cleanup was not confirmed.");
    return true;
  }

  async function run() {
    if (settled) return;
    if (!isAbsolute(path) || !isAbsolute(cwd) || path.includes("\0") || cwd.includes("\0") ||
        !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 ||
        cwd.length > MAX_FRAME_BYTES || task.length > MAX_FRAME_BYTES ||
        Buffer.byteLength(JSON.stringify(cwd)) > MAX_FRAME_BYTES - 1024 ||
        Buffer.byteLength(JSON.stringify(task)) > MAX_FRAME_BYTES - 1024) {
      finish("failed", "Invalid ACP profile or prompt exceeds the transport limit.");
      return;
    }
    if (cancelRequested) {
      finish("cancelled", "Cancelled before submitting the ACP prompt.");
      return;
    }
    if (expired()) return;
    // Recheck the monotonic deadline if the timer is rounded down.
    const onTimer = () => {
      if (!expired()) timer = setTimeout(onTimer, Math.ceil(deadline - performance.now()));
    };
    timer = setTimeout(onTimer, Math.ceil(deadline - performance.now()));
    socket = createConnection({ path });
    socket.on("error", () => { disconnected = true; });
    const { readable, writable } = Duplex.toWeb(socket);
    const reader = readable.getReader();
    const input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done || expired()) {
          controller.close();
          return;
        }
        if (!(value instanceof Uint8Array)) throw new Error("Expected ACP socket bytes");
        wireBytes += value.byteLength;
        if (wireBytes > MAX_RUN_BYTES) {
          finish("failed", "ACP input exceeded the transport limit; remote cleanup was not confirmed.");
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel: () => reader.cancel(),
    });
    const unsupported = async () => { throw RequestError.methodNotFound("Unsupported client capability"); };
    const client = new ClientSideConnection(() => ({
      readTextFile: unsupported,
      writeTextFile: unsupported,
      createTerminal: unsupported,
      terminalOutput: unsupported,
      releaseTerminal: unsupported,
      waitForTerminalExit: unsupported,
      killTerminal: unsupported,
      async requestPermission() { return { outcome: { outcome: "cancelled" } }; },
      async sessionUpdate(notification) {
        if (expired()) return;
        if (++updates > MAX_UPDATES) {
          finish("failed", "ACP update limit exceeded; remote cleanup was not confirmed.");
          return;
        }
        if (!cancelPrompt || notification?.sessionId !== sessionId) return;
        const update = notification.update;
        if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text" ||
            typeof update.content.text !== "string") return;
        const remaining = MAX_TEXT - text.length;
        text += update.content.text.slice(0, remaining);
        truncated ||= update.content.text.length > remaining;
      },
    }), ndJsonStream(writable, input, { maxMessageBytes: MAX_FRAME_BYTES }));
    // The SDK drains received replies before reporting stream closure.
    void client.closed.then(() => { disconnected = true; });

    const initialized = await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (expired()) return;
    if (cancelRequested) {
      finish("cancelled", "Cancelled before submitting the ACP prompt.");
      return;
    }
    const closeCapability = initialized?.agentCapabilities?.sessionCapabilities?.close;
    if (initialized?.protocolVersion !== PROTOCOL_VERSION || !closeCapability ||
        typeof closeCapability !== "object" || Array.isArray(closeCapability)) {
      finish("failed", "ACP v1 with session-close support is required.");
      return;
    }

    const created = await client.newSession({ cwd, mcpServers: [] });
    if (expired()) return;
    if (typeof created?.sessionId !== "string" || !created.sessionId || created.sessionId.length > 256) {
      finish("failed", "ACP did not return a usable session ID; remote cleanup was not confirmed.");
      return;
    }
    const id = sessionId = created.sessionId;
    let status: AcpOutcome["status"] = "cancelled";
    let message = "Cancelled before submitting the ACP prompt.";
    if (!cancelRequested) {
      const prompt = client.prompt({ sessionId: id, prompt: [{ type: "text", text: task }] });
      cancelPrompt = () => { void client.cancel({ sessionId: id }).catch(() => {}); };
      status = "failed";
      message = "ACP prompt failed.";
      try {
        const response = await prompt;
        if (expired()) return;
        if (STOP_REASONS.has(response?.stopReason)) stopReason = response.stopReason;
        if (stopReason === "end_turn") {
          status = "completed";
          message = "ACP prompt completed without assistant text.";
        } else if (stopReason === "cancelled") {
          status = "cancelled";
          message = "ACP agent confirmed cancellation.";
        } else {
          message = "ACP prompt did not complete normally.";
        }
      } catch {
        if (disconnected || socket.readableEnded || socket.destroyed) {
          if (!expired()) finish("disconnected", "ACP transport disconnected; remote stop or cleanup was not confirmed.");
          return;
        }
        // An RPC error gives no stop reason, but the known session still needs closing.
      } finally {
        cancelPrompt = undefined;
      }
    }

    if (expired()) return;
    closing = true;
    const closed = await client.closeSession({ sessionId: id });
    if (expired()) return;
    if (!closed || typeof closed !== "object" || Array.isArray(closed)) {
      finish("failed", "ACP session close was not confirmed.");
      return;
    }
    sessionClosed = true;
    finish(status, message);
  }

  void Promise.resolve().then(run).catch(() => {
    if (expired()) return;
    if (disconnected || socket?.readableEnded || socket?.destroyed) {
      finish("disconnected", "ACP transport disconnected; remote stop or cleanup was not confirmed.");
    } else {
      finish("failed", sessionId ? "ACP run failed; remote cleanup was not confirmed." : "ACP session setup failed.");
    }
  });

  return {
    result,
    requestCancel() {
      if (expired() || cancelRequested || closing) return false;
      cancelRequested = true;
      cancelPrompt?.();
      return true;
    },
    dispose() {
      finish("disconnected", "ACP transport disposed; remote stop or cleanup was not confirmed.");
    },
  };
}
