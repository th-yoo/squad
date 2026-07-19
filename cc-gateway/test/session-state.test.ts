import { test, expect } from "bun:test";
import { encodeHandle, decodeHandle, SessionStore, tmuxSessionName } from "../src/session-state.ts";

test("handle encode/decode round-trips pane + transcriptPath", () => {
  const s = { pane: "%42", transcriptPath: "/home/u/.claude/projects/-w/abc.jsonl" };
  const enc = encodeHandle(s);
  expect(typeof enc).toBe("string");
  expect(decodeHandle(enc)).toEqual(s);
});

test("decode of garbage → null (never throws)", () => {
  expect(decodeHandle("not-base64!!")).toBeNull();
  expect(decodeHandle("")).toBeNull();
});

test("SessionStore tracks per-session offset", () => {
  const st = new SessionStore();
  st.init("agent:proj:main", { pane: "%1", transcriptPath: "/t.jsonl" });
  expect(st.offset("agent:proj:main")).toBe(0);
  st.setOffset("agent:proj:main", 128);
  expect(st.offset("agent:proj:main")).toBe(128);
  expect(st.get("agent:proj:main")!.pane).toBe("%1");
  st.drop("agent:proj:main");
  expect(st.get("agent:proj:main")).toBeUndefined();
});

test("tmuxSessionName is deterministic and tmux-safe", () => {
  expect(tmuxSessionName("agent:proj:main")).toBe("cc_agent_proj_main");
  expect(tmuxSessionName("agent:proj:main")).toBe(tmuxSessionName("agent:proj:main"));
});
