import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { deliverRoom, flushAll, type TmuxRun } from "../src/deliver.ts";
import * as ch from "../src/channels.ts";
import * as groups from "../src/groups.ts";
import { registerAgent } from "../src/registry.ts";
import { getDelivered } from "../src/registry.ts";
import { appendMessage } from "../src/messages.ts";

// ---- fake tmux driver -------------------------------------------------------
// A pane is described by whether it's alive (present in `list-panes`) and what
// its `capture-pane` screen looks like. send-keys calls are recorded so a test
// can assert an inject happened (and with what text).

const IDLE = "❯ \n  ⏵⏵ auto mode on · ← for agents"; // idle+empty prompt (real claude TUI), no busy marker
const BUSY = "❯ \n  ⏵⏵ auto mode on · esc to interrupt"; // mid-turn — must NOT inject

interface SendKey { pane: string; text: string | null; enter: boolean; socket: string | null }

interface FakeConfig {
  alive: Set<string>; // pane ids present in list-panes -a
  screen: Map<string, string>; // pane id -> capture-pane output (default IDLE)
}

function makeFake(cfg: FakeConfig) {
  const sends: SendKey[] = [];
  const run: TmuxRun = (args: string[]) => {
    // strip a possible leading "-S <socket>"
    let socket: string | null = null;
    let a = args;
    if (a[0] === "-S") { socket = a[1] ?? null; a = a.slice(2); }
    const sub = a[0];
    if (sub === "list-panes") {
      return { stdout: [...cfg.alive].join("\n"), exitCode: 0 };
    }
    if (sub === "capture-pane") {
      // capture-pane -p -t <pane>
      const pane = a[a.indexOf("-t") + 1]!;
      return { stdout: cfg.screen.get(pane) ?? IDLE, exitCode: 0 };
    }
    if (sub === "send-keys") {
      // send-keys -t <pane> -l <text>   OR   send-keys -t <pane> Enter
      const pane = a[a.indexOf("-t") + 1]!;
      const li = a.indexOf("-l");
      if (li >= 0) sends.push({ pane, text: a[li + 1] ?? null, enter: false, socket });
      else sends.push({ pane, text: null, enter: true, socket });
      return { stdout: "", exitCode: 0 };
    }
    return { stdout: "", exitCode: 0 };
  };
  return { run, sends };
}

// ---- scenario setup ---------------------------------------------------------

function setup(opts: {
  room?: string;
  members: Array<{ id: string; pane: string | null; socket?: string | null }>;
}) {
  const db = freshDb();
  const name = opts.room ?? "r";
  const g = groups.createGroup(db, name);
  for (const m of opts.members) {
    registerAgent(db, { id: m.id, name: m.id });
    ch.addMember(db, g.channelId, m.id, false);
    if (m.pane) ch.setMembershipPane(db, g.channelId, m.id, m.pane, m.socket ?? null);
  }
  return { db, channelId: g.channelId };
}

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

test("idle+empty pane: send-keys carries the message text and delivered advances to its seq", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m = say(db, channelId, "alice", "hello world");
  const fake = makeFake({ alive: new Set(["%1"]), screen: new Map() }); // default IDLE

  deliverRoom(db, channelId, "alice", fake.run);

  // injected: one -l text send + one Enter send
  const literal = fake.sends.filter((s) => s.text !== null);
  const enters = fake.sends.filter((s) => s.enter);
  expect(literal.length).toBe(1);
  expect(enters.length).toBe(1);
  expect(literal[0]!.pane).toBe("%1");
  expect(literal[0]!.text).toContain("hello world");
  expect(literal[0]!.text).toContain("[squad #r]");

  // watermark advanced to the injected message's seq
  expect(getDelivered(db, channelId, "bob")).toBe(m.seq);
});

// ---- 2. (B1) re-deliver only injects the NEW message; never skips past one --

test("(B1) a later message injects on the next pass and delivered advances exactly to it", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m1 = say(db, channelId, "alice", "first");
  const fake = makeFake({ alive: new Set(["%1"]), screen: new Map() });

  deliverRoom(db, channelId, "alice", fake.run);
  expect(getDelivered(db, channelId, "bob")).toBe(m1.seq);
  const after1 = fake.sends.filter((s) => s.text !== null).length;
  expect(after1).toBe(1);

  // a brand-new message appended AFTER the first delivery
  const m2 = say(db, channelId, "alice", "second");
  deliverRoom(db, channelId, "alice", fake.run);

  const literal = fake.sends.filter((s) => s.text !== null);
  expect(literal.length).toBe(2); // exactly one more inject
  expect(literal[1]!.text).toContain("second");
  expect(literal[1]!.text).not.toContain("first"); // not re-sent
  // delivered lands exactly on m2.seq — never past it
  expect(getDelivered(db, channelId, "bob")).toBe(m2.seq);
});

test("(B1) delivered never advances past an un-injected message (busy then idle)", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  const m1 = say(db, channelId, "alice", "one");
  // pane busy on the first pass: NOT injected, watermark frozen
  const busy = makeFake({ alive: new Set(["%1"]), screen: new Map([["%1", BUSY]]) });
  deliverRoom(db, channelId, "alice", busy.run);
  expect(busy.sends.length).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBe(0);

  // a second message arrives, pane now idle → both injected in one feed,
  // delivered advances to the LAST (m2), having injected m1 too (never skipped).
  const m2 = say(db, channelId, "alice", "two");
  const idle = makeFake({ alive: new Set(["%1"]), screen: new Map() });
  deliverRoom(db, channelId, "alice", idle.run);
  const literal = idle.sends.filter((s) => s.text !== null);
  expect(literal.length).toBe(1);
  expect(literal[0]!.text).toContain("one");
  expect(literal[0]!.text).toContain("two");
  expect(getDelivered(db, channelId, "bob")).toBe(m2.seq);
  expect(m2.seq).toBe(m1.seq + 1);
});

// ---- 3. busy pane → no inject, watermark unchanged --------------------------

test("busy pane ('esc to interrupt'): no send-keys, delivered stays at 0", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%1" }] });
  say(db, channelId, "alice", "ping");
  const fake = makeFake({ alive: new Set(["%1"]), screen: new Map([["%1", BUSY]]) });

  deliverRoom(db, channelId, "alice", fake.run);

  expect(fake.sends.length).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBe(0);
});

// ---- 4. dead pane → markPaneOffline, no inject ------------------------------

test("dead pane (id absent from list-panes): flips status offline, no inject", () => {
  const { db, channelId } = setup({ members: [{ id: "bob", pane: "%9" }] });
  say(db, channelId, "alice", "ping");
  // %9 is NOT in the alive set
  const fake = makeFake({ alive: new Set(["%1", "%2"]), screen: new Map() });

  deliverRoom(db, channelId, "alice", fake.run);

  expect(fake.sends.length).toBe(0);
  const infos = ch.recipientInfos(db, channelId, "alice");
  const bob = infos.find((i) => i.agentId === "bob")!;
  expect(bob.status).toBe("offline");
  // direct membership query corroborates
  const row = db.query<{ status: string }, [string]>(
    "SELECT status FROM memberships WHERE pane=?").get("%9");
  expect(row?.status).toBe("offline");
  expect(getDelivered(db, channelId, "bob")).toBe(0);
});

// ---- 5. sender is excluded --------------------------------------------------

test("sender is never injected to itself", () => {
  // both members have live idle panes; alice is the sender
  const { db, channelId } = setup({
    members: [{ id: "alice", pane: "%1" }, { id: "bob", pane: "%2" }],
  });
  say(db, channelId, "alice", "hello");
  const fake = makeFake({ alive: new Set(["%1", "%2"]), screen: new Map() });

  deliverRoom(db, channelId, "alice", fake.run);

  const literal = fake.sends.filter((s) => s.text !== null);
  // only bob (%2) gets it; alice (%1) does not
  expect(literal.map((s) => s.pane)).toEqual(["%2"]);
  expect(literal.some((s) => s.pane === "%1")).toBe(false);
  // alice's own watermark is never touched
  expect(getDelivered(db, channelId, "alice")).toBe(0);
  expect(getDelivered(db, channelId, "bob")).toBeGreaterThan(0);
});

// ---- 5b. (--to) scoped delivery: only listed recipients are injected ---------

test("(--to) scoped message reaches the listed recipient only; non-recipient is skipped and never retried", () => {
  // both a (%1) and b (%2) are idle members; sender posts a message scoped to ONLY a.
  const { db, channelId } = setup({
    members: [{ id: "a", pane: "%1" }, { id: "b", pane: "%2" }],
  });
  const scoped = sayTo(db, channelId, "sender", ["a"], "for-a-only");
  const fake = makeFake({ alive: new Set(["%1", "%2"]), screen: new Map() });

  deliverRoom(db, channelId, "sender", fake.run);

  const literal = fake.sends.filter((s) => s.text !== null);
  // a (%1) got the inject; b (%2) did NOT.
  expect(literal.map((s) => s.pane)).toEqual(["%1"]);
  expect(literal[0]!.text).toContain("for-a-only");
  expect(literal.some((s) => s.pane === "%2")).toBe(false);

  // b's watermark advanced PAST the invisible message so a re-pass never re-attempts b.
  expect(getDelivered(db, channelId, "b")).toBe(scoped.seq);
  expect(getDelivered(db, channelId, "a")).toBe(scoped.seq);

  // a follow-up flush does NOT inject again for b (nothing pending), even though it never saw the scoped msg.
  flushAll(db, fake.run);
  const after = fake.sends.filter((s) => s.text !== null);
  expect(after.length).toBe(1); // still just the one inject (to a)
  expect(after.some((s) => s.pane === "%2")).toBe(false);

  // a subsequent BROADCAST reaches both a and b.
  const bcast = say(db, channelId, "sender", "for-everyone");
  deliverRoom(db, channelId, "sender", fake.run);
  const final = fake.sends.filter((s) => s.text !== null);
  const broadcastSends = final.filter((s) => s.text!.includes("for-everyone"));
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
  // bob is in both rooms on the SAME pane %1
  for (const g of [r1, r2]) {
    ch.addMember(db, g.channelId, "bob", false);
    ch.setMembershipPane(db, g.channelId, "bob", "%1", null);
  }
  // each room has a fresh message (from alice, who is not a recipient here)
  const a1 = say(db, r1.channelId, "alice", "from-alpha");
  const a2 = say(db, r2.channelId, "alice", "from-beta");

  const fake = makeFake({ alive: new Set(["%1"]), screen: new Map() });
  flushAll(db, fake.run);

  const literal = fake.sends.filter((s) => s.text !== null);
  // exactly TWO injects — one per room — not a single merged blob
  expect(literal.length).toBe(2);
  const texts = literal.map((s) => s.text!);
  const alpha = texts.find((t) => t.includes("[squad #alpha]"));
  const beta = texts.find((t) => t.includes("[squad #beta]"));
  expect(alpha).toBeDefined();
  expect(beta).toBeDefined();
  expect(alpha).toContain("from-alpha");
  expect(alpha).not.toContain("from-beta"); // not merged
  expect(beta).toContain("from-beta");
  expect(beta).not.toContain("from-alpha");

  // per-room watermarks each advance to their own message
  expect(getDelivered(db, r1.channelId, "bob")).toBe(a1.seq);
  expect(getDelivered(db, r2.channelId, "bob")).toBe(a2.seq);
});
