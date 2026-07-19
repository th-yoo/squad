// Task 1 feasibility-gate STUB — proves the trusted-tier imports load + inbound_claim claims.
// Replaced by the real merged entry in Task 7.
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "openclaw/plugin-sdk/acp-runtime-backend";
import { getAcpSessionManager } from "openclaw/plugin-sdk/acp-runtime";

const BACKEND_ID = "acp-tmux";

export default {
  id: "cc-gateway", name: "CC Gateway",
  register(api: any) {
    api.registerService({
      id: "cc-gateway-runtime",
      async start(ctx: any) {
        void getAcpSessionManager(); // GATE: trusted-tier import resolves at runtime
        registerAcpRuntimeBackend({
          id: BACKEND_ID,
          runtime: {
            async ensureSession(input: any) {
              return { sessionKey: input.sessionKey, backend: BACKEND_ID, runtimeSessionName: "stub", cwd: input.cwd };
            },
            async *runTurn(input: any) {
              yield { type: "text_delta", text: `echo: ${input.text}`, stream: "output", tag: "agent_message_chunk" };
              yield { type: "done", stopReason: "end_turn" };
            },
            async cancel() {},
            async close() {},
          },
        });
        ctx?.logger?.info?.("cc-gateway backend live");
      },
      async stop() { unregisterAcpRuntimeBackend(BACKEND_ID); },
    });
    api.on("inbound_claim", async (event: any) => {
      const text = String(event.content ?? "").trim();
      if (text === "!ping") return { handled: true, reply: { text: "pong (cc-gateway live)" } };
      return; // not ours
    });
  },
};
