// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mcpPrint, nativeSnapshot } from "./mcp-print";

const listing = (server: Record<string, unknown>, extra = {}) => ({
  request: async () => ({
    extensions: [
      {
        configKey: "probe",
        enabled: true,
        extension: { type: "mcp", server, env_keys: ["A"], ...extra },
      },
    ],
  }),
});
const http = (value: string, url = "https://probe.test") => ({
  name: "probe",
  url,
  headers: [{ name: "Authorization", value }],
});
const print = (server: Record<string, unknown>, extra = {}) =>
  mcpPrint(listing(server, extra) as never, "agent", {}, false, ["probe"]);

describe("mcpPrint", () => {
  it("changes with a native definition but not with a secret value", async () => {
    const base = await print(http("one"));
    expect(await print(http("two"))).toBe(base);
    expect(await print(http("one", "https://other.test"))).not.toBe(base);
    expect(await print(http("one"), { available_tools: ["read"] })).not.toBe(
      base,
    );
    expect(
      await print({ name: "probe", command: "probe", args: ["--a"] }),
    ).not.toBe(await print({ name: "probe", command: "probe", args: ["--b"] }));
  });

  it("changes with no extension the agent hasn't turned on", async () => {
    const off = (url: string) =>
      mcpPrint(listing(http("one", url)) as never, "agent", {}, false, []);
    expect(await off("https://one.test")).toBe(await off("https://two.test"));
  });

  it("changes when Goose subagents toggle and omits summon from per-agent config", async () => {
    const off = await mcpPrint(
      listing(http("one")) as never,
      "agent",
      {},
      false,
      [],
      false,
    );
    const on = await mcpPrint(
      listing(http("one")) as never,
      "agent",
      {},
      false,
      [],
      true,
    );
    expect(on).not.toBe(off);
    const snapshot = await nativeSnapshot({
      request: async () => ({
        extensions: [
          {
            configKey: "summon",
            enabled: true,
            extension: { type: "platform", name: "summon" },
          },
          {
            configKey: "probe",
            enabled: true,
            extension: { type: "mcp", server: http("one") },
          },
        ],
      }),
    } as never);
    expect(snapshot.servers.map((s) => s.name)).toEqual(["probe"]);
  });
});
