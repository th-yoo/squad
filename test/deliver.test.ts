import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { deliverRoom, flushAll, type MkInjector } from "../src/deliver.ts";
import * as ch from "../src/channels.ts";
import * as groups from "../src/groups.ts";
import { registerAgent, getDelivered } from "../src/registry.ts";
import { appendMessage } from "../src/messages.ts";
import type { MemberKind } from "../src/types.ts";

// ---- fake injector factory --------------------------------------------------
// deliver.ts speaks the pty port (inject/ready/alive), not tmux. A pane is described by
// whether it's alive and whether it's "ready" (idle+empty box). inject() calls are recorded.

interface Injected { pane: string; text: string; socket: string | null }
interface FakeConfig {
  alive: Set<string>;  // pane ids that exist
  busy?: Set<string>;  // DEFINITIVELY generating → ready()=false AND busy()=true (long backstop)
  dirty?: Set<string>; // not-ready but NOT busy (stale/half-typed read) → ready()=false, busy()=false (short deadline)
}

function makeFake(cfg: FakeConfig) {
  const sends: Injected[] = [];
  const mk: MkInjector = (socket, pane) => ({
    inject(text) { sends.push({ pane, text, socket }); },
    ready() { return !(cfg.busy?.has(pane)) && !(cfg.dirty?.has(pane)); },
    busy() { return !!cfg.busy?.has(pane); },
    alive() { return cfg.alive.has(pane); },
  });
  return { mk, sends };
}

// ---- scenario setup ---------------------------------------------------------

function setup(opts: {
  room?: string;
  members: Array<{ id: string; pane: string | null; socket?: string | null; kind?: MemberKind }>;
}) {
  const db = freshDb();
  const name = opts.room ?? "r";
  const g = groups.createGroup(db, name);
  for (const m of opts.members) {
    registerAgent(db, { id: m.id, name: m.id });
    ch.addMember(db, g.channelId, m.id, false);
    if (m.pane) ch.setMembershipPane(db, g.channelId, m.id, m.pane, m.socket ?? null, m.kind ?? "claude");
  }
  return { db, channelId: g.channelId };
}

// the injector factory receives each recipient's kind, so a goose member gets the goose gate.
test("deliverRoom passes member kind to the injector factory", () => {
  const { db, channelId } = setup({ members: [
    { id: "s", pane: null },                  // sender (no pane)
    { id: "c", pane: "%1" },                  // default claude
    { id: "g", pane: "%2", kind: "goose" },
  ]});
  const kinds: Record<string, string | undefined> = {};
  const mk: MkInjector = (_socket, pane, kind) => {
    kinds[pane] = kind;
    return { inject() {}, ready() { return true; }, busy() { return false; }, alive() { return true; } };
  };
  say(db, channelId, "s");
  deliverRoom(db, channelId, "s", mk);
  expect(kinds["%1"]).toBe("claude");   // calibrated kind → routed to the factory with its kind
  expect(kinds["%2"]).toBeUndefined();  // goose is pull-only (uncalibrated) → skipped before the factory
});

// kind=goose is pull-only (no push gate): never pushed — not even by the deadline force — and its
// watermark still advances, so the eventual goose-serve adapter delivers only new messages, not the
// whole backlog. (Same skip path guards any unknown/corrupt kind too.)
test("goose (pull-only) is never pushed, even past the deadline, but its watermark advances", () => {
  const { db, channelId } = setup({ members: [
    { id: "s", pane: null },
    { id: "g", pane: "%2", kind: "goose" },
    { id: "x", pane: "%3" }, // claude — a --to recipient, to exercise the invisible-tail path too
  ]});
  const fake = makeFake({ alive: new Set(["%2", "%3"]) });
  const m = sayTo(db, channelId, "s", ["x"], "for-x"); // not visible to g
  const future = () => m.ts + 999_999;                 // well past DEADLINE_MS
  deliverRoom(db, channelId, "s", fake.mk, future);
  flushAll(db, fake.mk, future);
  expect(fake.sends.find((s) => s.pane === "%2")).toBeUndefined(); // unknown kind pushed nothing
  expect(getDelivered(db, channelId, "g")).toBe(m.seq);           // yet caught up (no future flood)
});

// a DEFINITIVELY busy pane (model generating) is NOT force-injected past the short deadline — only
// past the long busy backstop. This is the fix that stops mid-turn injection (which garbles goose).
test("a busy pane is not force-injected within the busy backstop, only past it", () => {
  const { db, channelId } = setup({ members: [
    { id: "s", pane: null },
    { id: "c", pane: "%1" },
  ]});
  const fake = makeFake({ alive: new Set(["%1"]), busy: new Set(["%1"]) });
  const m = say(db, channelId, "s");
  deliverRoom(db, channelId, "s", fake.mk, () => m.ts + 10_000); // past DEADLINE_MS (4s) but busy → still deferred
  expect(fake.sends.length).toBe(0);                              // KEY: no mid-turn force
  deliverRoom(db, channelId, "s", fake.mk, () => m.ts + 70_000); // past BUSY_DEADLINE_MS (60s) → backstop force
  expect(fake.sends.length).toBe(1);
});

function say(db: any, channelId: string, senderId: string, text = "hi") {
  return appendMessage(db, {
    id: crypto.randomUUID(), channelId, senderId,
    role: "agent", kind: "text", content: { text }, ts: Date.now(),
  });
}
// like say(), but with a --to recipient subset (scoped delivery).
function sayTo(db: any, channelId: string, senderId: string, to: string[], text = "hi") {
  return appendMessage(db, {
    id: crypto.randomUUID(), channelId, senderId,
    role: "agent", kind: "text", content: { text }, to, ts: Date.now(),
  });
}

// ---- 1. idle+empty pane gets injected & watermark advances ------------------

test("ready pane: inject carries the message text and delivered advances to its seq", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m = say(db, channelId, "alice", "hello world");
  const fake = makeFake({ alive: new Set(["%1"]) }); // ready by default

  deliverRoom(db, channelId, "alice", fake.mk);

  expect(fake.sends.length).toBe(1);
  expect(fake.sends[0]!.pane).toBe("%1");
  expect(fake.sends[0]!.text).toContain("hello world");
  expect(fake.sends[0]!.text).toContain("[squad #r]");
  expect(getDelivered(db, channelId, "bob")).toBe(m.seq);
});

// ---- 2. (B1) re-deliver only injects the NEW message; never skips past one --

test("(B1) a later message injects on the next pass and delivered advances exactly to it", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m1 = say(db, channelId, "alice", "first");
  const fake = makeFake({ alive: new Set(["%1"]) });

  deliverRoom(db, channelId, "alice", fake.mk);
  expect(getDelivered(db, channelId, "bob")).toBe(m1.seq);
  expect(fake.sends.length).toBe(1);

  const m2 = say(db, channelId, "alice", "second");
  deliverRoom(db, channelId, "alice", fake.mk);

  expect(fake.sends.length).toBe(2); // exactly one more inject
  expect(fake.sends[1]!.text).toContain("second");
  expect(fake.sends[1]!.text).not.toContain("first"); // not re-sent
  expect(getDelivered(db, channelId, "bob")).toBe(m2.seq);
});

test("(B1) delivered never advances past an un-injected message (busy then idle)", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m1 = say(db, channelId, "alice", "one");
  // pane busy (not ready) on the first pass, message fresh (not overdue): frozen
  const busy = makeFake({ alive: new Set(["%1"]), busy: new Set(["%1"]) });
  deliverRoom(db, channelId, "alice", busy.mk, () => m1.ts + 100);
  expect(busy.sends.length).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBe(0);

  // a second message arrives, pane now ready → both injected in one feed.
  const m2 = say(db, channelId, "alice", "two");
  const idle = makeFake({ alive: new Set(["%1"]) });
  deliverRoom(db, channelId, "alice", idle.mk);
  expect(idle.sends.length).toBe(1);
  expect(idle.sends[0]!.text).toContain("one");
  expect(idle.sends[0]!.text).toContain("two");
  expect(getDelivered(db, channelId, "bob")).toBe(m2.seq);
  expect(m2.seq).toBe(m1.seq + 1);
});

// ---- 3. busy + not overdue → defer; overdue → deliver anyway (A′ deadline) ---

test("busy (not-ready) pane that isn't overdue: no inject, delivered stays at 0", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m = say(db, channelId, "alice", "ping");
  const fake = makeFake({ alive: new Set(["%1"]), busy: new Set(["%1"]) });

  deliverRoom(db, channelId, "alice", fake.mk, () => m.ts + 100); // fresh → not overdue

  expect(fake.sends.length).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBe(0);
});

test("(A′) an OVERDUE message is delivered to a stale/dirty (not-busy) not-ready pane (no silent stall)", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m = say(db, channelId, "alice", "urgent");
  const fake = makeFake({ alive: new Set(["%1"]), dirty: new Set(["%1"]) }); // not ready, but NOT busy

  // before the deadline → still deferred
  deliverRoom(db, channelId, "alice", fake.mk, () => m.ts + 1000);
  expect(fake.sends.length).toBe(0);

  // past the short deadline (>4s) → delivered (a stale read must not stall forever)
  deliverRoom(db, channelId, "alice", fake.mk, () => m.ts + 5000);
  expect(fake.sends.length).toBe(1);
  expect(fake.sends[0]!.text).toContain("urgent");
  expect(getDelivered(db, channelId, "bob")).toBe(m.seq);
});

// ---- 4. dead pane → markPaneOffline, no inject ------------------------------

test("dead pane (not alive): flips status offline, no inject", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%9" }] });
  say(db, channelId, "alice", "ping");
  const fake = makeFake({ alive: new Set(["%1", "%2"]) }); // %9 not alive

  deliverRoom(db, channelId, "alice", fake.mk);

  expect(fake.sends.length).toBe(0);
  const bob = ch.recipientInfos(db, channelId, "alice").find((i) => i.agentId === "bob")!;
  expect(bob.status).toBe("offline");
  const row = db.query<{ status: string }, [string]>("SELECT status FROM memberships WHERE pane=?").get("%9");
  expect(row?.status).toBe("offline");
  expect(getDelivered(db, channelId, "bob")).toBe(0);
});

// ---- 5. sender is excluded --------------------------------------------------

test("sender is never injected to itself", () => {
  const { db, channelId } = setup({
    members: [{ id: "alice", pane: "%1" }, { id: "bob", pane: "%2" }],
  });
  say(db, channelId, "alice", "hello");
  const fake = makeFake({ alive: new Set(["%1", "%2"]) });

  deliverRoom(db, channelId, "alice", fake.mk);

  expect(fake.sends.map((s) => s.pane)).toEqual(["%2"]); // only bob, not alice's own pane
  expect(getDelivered(db, channelId, "alice")).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBeGreaterThan(0);
});

// ---- 5b. (--to) scoped delivery: only listed recipients are injected ---------

test("(--to) scoped message reaches the listed recipient only; non-recipient skipped and not retried", () => {
  const { db, channelId } = setup({
    members: [{ id: "a", pane: "%1" }, { id: "b", pane: "%2" }],
  });
  const scoped = sayTo(db, channelId, "sender", ["a"], "for-a-only");
  const fake = makeFake({ alive: new Set(["%1", "%2"]) });

  deliverRoom(db, channelId, "sender", fake.mk);

  expect(fake.sends.map((s) => s.pane)).toEqual(["%1"]); // only a (%1)
  expect(fake.sends[0]!.text).toContain("for-a-only");
  // smart reply-hint: a scoped message suggests replying back to the thread (the sender), not broadcast
  expect(fake.sends[0]!.text).toContain('--to sender');
  // b's watermark advanced PAST the invisible message — a re-pass never re-attempts b.
  expect(getDelivered(db, channelId, "b")).toBe(scoped.seq);
  expect(getDelivered(db, channelId, "a")).toBe(scoped.seq);

  flushAll(db, fake.mk);
  expect(fake.sends.length).toBe(1); // still just the one inject (to a)

  // a subsequent BROADCAST reaches both a and b.
  const bcast = say(db, channelId, "sender", "for-everyone");
  deliverRoom(db, channelId, "sender", fake.mk);
  const broadcastSends = fake.sends.filter((s) => s.text.includes("for-everyone"));
  expect(broadcastSends.map((s) => s.pane).sort()).toEqual(["%1", "%2"]);
  expect(getDelivered(db, channelId, "a")).toBe(bcast.seq);
  expect(getDelivered(db, channelId, "b")).toBe(bcast.seq);
});

// ---- 6. (S2) one inject per room for a member in two rooms (same pane) -------

test("(S2) member in TWO rooms gets ONE inject per room via flushAll — not merged", () => {
  const db = freshDb();
  const r1 = groups.createGroup(db, "alpha");
  const r2 = groups.createGroup(db, "beta");
  registerAgent(db, { id: "bob", name: "bob" });
  registerAgent(db, { id: "alice", name: "alice" });
  for (const g of [r1, r2]) {
    ch.addMember(db, g.channelId, "bob", false);
    ch.setMembershipPane(db, g.channelId, "bob", "%1", null);
  }
  const a1 = say(db, r1.channelId, "alice", "from-alpha");
  const a2 = say(db, r2.channelId, "alice", "from-beta");

  const fake = makeFake({ alive: new Set(["%1"]) });
  flushAll(db, fake.mk);

  expect(fake.sends.length).toBe(2); // one per room, not a merged blob
  const texts = fake.sends.map((s) => s.text);
  const alpha = texts.find((t) => t.includes("[squad #alpha]"));
  const beta = texts.find((t) => t.includes("[squad #beta]"));
  expect(alpha).toContain("from-alpha");
  expect(alpha).not.toContain("from-beta");
  expect(beta).toContain("from-beta");
  expect(beta).not.toContain("from-alpha");
  expect(getDelivered(db, r1.channelId, "bob")).toBe(a1.seq);
  expect(getDelivered(db, r2.channelId, "bob")).toBe(a2.seq);
});
