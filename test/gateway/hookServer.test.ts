import { test, expect } from "bun:test";
import { buildHookApp, type HookEvent } from "../../src/gateway/hookServer.ts";

const post = (app: (r: Request) => Promise<Response>, body: unknown) =>
  app(new Request("http://x/hook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

test("valid hook POST invokes onEvent and returns 200", async () => {
  const seen: HookEvent[] = [];
  const app = buildHookApp((e) => seen.push(e));
  const r = await post(app, { hook_event_name: "Stop", session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w" });
  expect(r.status).toBe(200);
  expect(seen).toEqual([{ hook_event_name: "Stop", session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w" }]);
});

test("malformed body still returns 200 (hooks must never fail) and does not invoke onEvent", async () => {
  const seen: HookEvent[] = [];
  const app = buildHookApp((e) => seen.push(e));
  const bad = await app(new Request("http://x/hook", { method: "POST", body: "not json" }));
  expect(bad.status).toBe(200);
  const missing = await post(app, { session_id: "s1" }); // no hook_event_name
  expect(missing.status).toBe(200);
  expect(seen).toEqual([]);
});

test("a throwing onEvent is swallowed — response is still 200", async () => {
  const app = buildHookApp(() => { throw new Error("handler bug"); });
  const r = await post(app, { hook_event_name: "Stop", session_id: "s1" });
  expect(r.status).toBe(200);
});

test("GET /health ok; anything else 404", async () => {
  const app = buildHookApp(() => {});
  expect((await app(new Request("http://x/health"))).status).toBe(200);
  expect((await app(new Request("http://x/other"))).status).toBe(404);
});
