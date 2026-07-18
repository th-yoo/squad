import { test, expect } from "bun:test";
import { parseGatewayConfig, routeForChannel, channelForCwd, deriveRoute } from "../../src/gateway/config.ts";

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

test("deriveRoute: workdir → cc-<basename> channel + basename room, tilde-expanded", () => {
  expect(deriveRoute("~/z2/meta-harness", HOME)).toEqual({
    channel: "cc-meta-harness",
    route: { room: "meta-harness", workdir: "/Users/u/z2/meta-harness" },
  });
  expect(deriveRoute("/abs/Squad/", HOME)).toEqual({          // trailing slash + uppercase normalized
    channel: "cc-squad",
    route: { room: "squad", workdir: "/abs/Squad" },
  });
  expect(deriveRoute("/", HOME)).toBeNull();                  // no basename → nothing usable
});

test("projects list auto-derives channels; explicit channels win on name collision", () => {
  const raw = JSON.stringify({
    allowUsers: ["*"],
    projects: ["~/z2/meta-harness", "~/z2/squad"],
    channels: { "cc-squad": { room: "squad", workdir: "/custom/squad" } },
  });
  const cfg = parseGatewayConfig(raw, HOME);
  expect(cfg.allowUsers).toEqual(["*"]);
  expect(cfg.channels["cc-meta-harness"]).toEqual({ room: "meta-harness", workdir: "/Users/u/z2/meta-harness" });
  // explicit cc-squad entry is kept; the derived one does not overwrite it
  expect(cfg.channels["cc-squad"]).toEqual({ room: "squad", workdir: "/custom/squad" });
  expect(Object.keys(cfg.channels).sort()).toEqual(["cc-meta-harness", "cc-squad"]);
});

test("channelForCwd resolves a project-derived workdir back to its channel", () => {
  const cfg = parseGatewayConfig(JSON.stringify({ projects: ["~/z2/squad"] }), HOME);
  expect(channelForCwd(cfg, "/Users/u/z2/squad")).toBe("cc-squad");
});

test("a malformed projects field degrades alone — port/channels unaffected", () => {
  const raw = JSON.stringify({ projects: "not-an-array", channels: { good: { room: "ok", workdir: "/w" } } });
  const cfg = parseGatewayConfig(raw, HOME);
  expect(cfg.port).toBe(4321);
  expect(Object.keys(cfg.channels)).toEqual(["good"]); // no crash, derived block just skipped
});

test("deriveRoute caps a very long basename so cc-<room> stays within Slack's 80-char limit", () => {
  const long = "/p/" + "a".repeat(120);
  const d = deriveRoute(long, HOME)!;
  expect(d.channel.length).toBeLessThanOrEqual(80);
  expect(d.channel.startsWith("cc-")).toBe(true);
});
