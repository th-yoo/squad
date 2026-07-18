import { test, expect } from "bun:test";
import { chunkText, shouldBridge } from "../../src/gateway/slack.ts";

test("chunkText: short text is one chunk; long text splits preferring newlines", () => {
  expect(chunkText("hi")).toEqual(["hi"]);
  const text = "a".repeat(10) + "\n" + "b".repeat(10) + "\n" + "c".repeat(10);
  expect(chunkText(text, 25)).toEqual(["a".repeat(10) + "\n" + "b".repeat(10), "c".repeat(10)]);
});

test("chunkText: a single unbreakable run hard-splits at max", () => {
  const chunks = chunkText("x".repeat(50), 20);
  expect(chunks).toEqual(["x".repeat(20), "x".repeat(20), "x".repeat(10)]);
});

test("shouldBridge: allows plain user messages from allowlisted users only", () => {
  expect(shouldBridge({ user: "U1", text: "hi" }, ["U1"])).toBe(true);
  expect(shouldBridge({ user: "U2", text: "hi" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "hi" }, [])).toBe(false); // empty allowlist = deny all
});

test("shouldBridge: rejects bots, subtypes, and empty text", () => {
  expect(shouldBridge({ user: "U1", text: "hi", bot_id: "B1" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "hi", subtype: "message_changed" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1" }, ["U1"])).toBe(false);
});

test("shouldBridge: allowUsers ['*'] allows any real user but still rejects bots/subtypes/empty", () => {
  expect(shouldBridge({ user: "U_ANY", text: "hi" }, ["*"])).toBe(true);
  expect(shouldBridge({ user: "U_OTHER", text: "hi" }, ["*"])).toBe(true);
  expect(shouldBridge({ user: "U1", text: "hi", bot_id: "B1" }, ["*"])).toBe(false); // no echo loop
  expect(shouldBridge({ user: "U1", text: "hi", subtype: "message_changed" }, ["*"])).toBe(false);
  expect(shouldBridge({ text: "hi" }, ["*"])).toBe(false); // no user id
  expect(shouldBridge({ user: "U1", text: "" }, ["*"])).toBe(false);
});
