import { test, expect } from "bun:test";
import { parseGatewayConfig } from "../../src/gateway/config.ts";
import { listRooms, resolveAssistantRoom, routeForRoom } from "../../src/gateway/routing.ts";

const cfg = parseGatewayConfig(JSON.stringify({
  allowUsers: ["*"],
  channels: {
    "cc-squad": { room: "squad", workdir: "/w/squad" },
    "cc-meta": { room: "meta", workdir: "/w/meta" },
  },
}), "/Users/u");

test("routeForRoom finds a room's channel+route; unknown → null", () => {
  expect(routeForRoom(cfg, "meta")).toEqual({ channel: "cc-meta", route: { room: "meta", workdir: "/w/meta" } });
  expect(routeForRoom(cfg, "nope")).toBeNull();
});

test("listRooms pairs every channel with its route", () => {
  expect(listRooms(cfg).map((r) => r.route.room).sort()).toEqual(["meta", "squad"]);
});

test("resolveAssistantRoom: viewed channel (context) wins", () => {
  const r = resolveAssistantRoom(cfg, { contextChannelName: "cc-meta", selectedRoom: "squad" });
  expect(r?.route.room).toBe("meta"); // context beats the selection
});

test("resolveAssistantRoom: falls back to the selected room when context is absent/unmapped", () => {
  expect(resolveAssistantRoom(cfg, { selectedRoom: "squad" })?.route.room).toBe("squad");
  expect(resolveAssistantRoom(cfg, { contextChannelName: "cc-random", selectedRoom: "squad" })?.route.room).toBe("squad");
});

test("resolveAssistantRoom: falls back to the first configured project when nothing else resolves", () => {
  expect(resolveAssistantRoom(cfg, {})?.route.room).toBe("squad"); // insertion order
});

test("resolveAssistantRoom: no projects configured → null", () => {
  const empty = parseGatewayConfig(JSON.stringify({ allowUsers: ["*"] }), "/Users/u");
  expect(resolveAssistantRoom(empty, { selectedRoom: "x" })).toBeNull();
});
