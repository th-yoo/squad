import { z } from "zod";

const Hook = z.object({
  hook_event_name: z.string(),
  session_id: z.string(),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  message: z.string().optional(),
  tool_name: z.string().optional(),   // PreToolUse: which tool claude wants to run
  tool_input: z.unknown().optional(), // PreToolUse: its arguments
}).passthrough();
export type HookEvent = z.infer<typeof Hook>;

/**
 * Localhost listener CC hooks POST into. ALWAYS 200 on /hook — a hook curl must never surface an
 * error into a Claude Code session, whatever the gateway's state. onEvent is AWAITED so a caller
 * (and tests) can rely on processing being done when the response lands. Most events return nothing
 * and get a `{ok:true}` body; a PreToolUse handler may return a JSON string (the permission decision)
 * which is sent verbatim as the response body so the approval shim can hand it back to Claude Code.
 * The hook shims' `curl --max-time` bounds what a real session ever waits.
 */
export function buildHookApp(
  onEvent: (e: HookEvent) => void | string | Promise<void | string>,
): (req: Request) => Promise<Response> {
  const ok = new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  return async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/hook") {
      try {
        const p = Hook.safeParse(await req.json());
        if (p.success) {
          const body = await onEvent(p.data);
          if (typeof body === "string") return new Response(body, { headers: { "content-type": "application/json" } });
        }
      } catch { /* unparseable body or handler bug — swallow */ }
      return ok.clone();
    }
    if (req.method === "GET" && path === "/health") return ok.clone();
    return new Response("not found", { status: 404 });
  };
}
