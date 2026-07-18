import { test, expect } from "bun:test";
import { freshDb } from "../helpers.ts";
import { buildApp } from "../../src/http.ts";
import { makeSquadClient } from "../../src/gateway/squadClient.ts";

function harness() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const client = makeSquadClient("http://x", "yoo", (req) => app(req));
  return { db, app, client };
}

test("ensureSeat + send: message lands in the room from member yoo", async () => {
  const { client, app } = harness();
  await client.ensureSeat("meta-harness");
  await client.send("meta-harness", "hello from slack");
  const r = await app(new Request("http://x/groups/meta-harness/messages?since=0"));
  const msgs = (await r.json()) as any[];
  expect(msgs.length).toBe(1);
  expect(msgs[0].senderId).toBe("yoo");
  expect(msgs[0].content.text).toBe("hello from slack");
});

test("ensureSeat is idempotent (second call does not throw or duplicate)", async () => {
  const { client, app } = harness();
  await client.ensureSeat("r");
  await client.ensureSeat("r");
  const members = (await (await app(new Request("http://x/groups/r/members"))).json()) as any[];
  expect(members.filter((m) => m.agentId === "yoo").length).toBe(1);
});

test("hasPaneMember: false for seat-only room, true once a pane member joins", async () => {
  const { client } = harness();
  await client.ensureSeat("r");
  expect(await client.hasPaneMember("r")).toBe(false);
  await client.joinPane("r", "r-agent", "%7", null);
  expect(await client.hasPaneMember("r")).toBe(true);
});

test("hasPaneMember on a nonexistent room → false (no throw)", async () => {
  const { client } = harness();
  expect(await client.hasPaneMember("nope")).toBe(false);
});

test("send to a room it never seated → throws with the squad error message", async () => {
  const { client } = harness();
  await expect(client.send("ghost", "x")).rejects.toThrow(/no such group/);
});
