import { test, expect } from "bun:test";
import { parseGatewayConfig, routeForChannel, channelForCwd } from "../../src/gateway/config.ts";

const HOME = "/Users/u";
const RAW = JSON.stringify({
  allowUsers: ["U0AAA"],
  channels: {
    "cc-meta-harness": { room: "meta-harness", workdir: "~/z2/meta-harness" },
    "cc-squad": { room: "squad", workdir: "/abs/squad" },
  },
});

test("parseGatewayConfig applies defaults and expands ~ in workdirs", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(cfg.port).toBe(4321);
  expect(cfg.squadUrl).toBe("http://127.0.0.1:4319");
  expect(cfg.member).toBe("yoo");
  expect(cfg.allowUsers).toEqual(["U0AAA"]);
  expect(cfg.channels["cc-meta-harness"]!.workdir).toBe("/Users/u/z2/meta-harness");
  expect(cfg.channels["cc-squad"]!.workdir).toBe("/abs/squad");
});

test("parseGatewayConfig on null/garbage returns empty config (no channels)", () => {
  expect(parseGatewayConfig(null, HOME).channels).toEqual({});
  expect(parseGatewayConfig("not json", HOME).channels).toEqual({});
});

test("routeForChannel maps by channel name; unmapped → null", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(routeForChannel(cfg, "cc-squad")).toEqual({ room: "squad", workdir: "/abs/squad" });
  expect(routeForChannel(cfg, "random")).toBeNull();
});

test("channelForCwd matches expanded workdir exactly", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(channelForCwd(cfg, "/Users/u/z2/meta-harness")).toBe("cc-meta-harness");
  expect(channelForCwd(cfg, "/Users/u/z2/meta-harness/sub")).toBeNull();
  expect(channelForCwd(cfg, "/elsewhere")).toBeNull();
});

test("invalid route entries are dropped, valid ones kept (room must be a squad id)", () => {
  const raw = JSON.stringify({ channels: {
    good: { room: "ok_room-1", workdir: "/w" },
    bad: { room: "NOT VALID!", workdir: "/w" },   // violates squad's [a-z0-9_-]+ id pattern
    worse: { room: "x" },                          // missing workdir
  } });
  expect(Object.keys(parseGatewayConfig(raw, HOME).channels)).toEqual(["good"]);
  // member is a squad id too — invalid values fall back rather than 401 at RPC time
  expect(parseGatewayConfig(JSON.stringify({ member: "Bad Id!" }), HOME).member).toBe("yoo");
});

test("a malformed top-level field degrades alone — valid channels survive", () => {
  const raw = JSON.stringify({ port: "not-a-number", allowUsers: "nope", channels: { good: { room: "ok", workdir: "/w" } } });
  const cfg = parseGatewayConfig(raw, HOME);
  expect(cfg.port).toBe(4321);
  expect(cfg.allowUsers).toEqual([]);
  expect(Object.keys(cfg.channels)).toEqual(["good"]);
});
