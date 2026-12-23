import { describe, expect, it, vi } from "vitest";
import {
  MCP_SETTLE_MS,
  untilMcpSettled,
  clearMcpFailures,
  claudeServers,
  envName,
  isServer,
  launchList,
  mcpFailureNote,
  mcpFailures,
  mcpFingerprint,
  mcpStatus,
  NOT_OWNERS,
  mcpPaused,
  newSlot,
  type McpList,
  reportMcpFailures,
  subscribeMcpFailures,
  startList,
} from "./mcp-servers";

const list: McpList = {
  servers: [
    {
      name: "docs",
      enabled: true,
      slot: "00000000000000aa",
      transport: "stdio",
      command: "docs-mcp",
      args: ["--quiet"],
      env: ["TOKEN"],
    },
    {
      name: "off",
      enabled: false,
      slot: "00000000000000bb",
      transport: "http",
      url: "https://example.com/mcp",
      headers: [],
    },
  ],
  enabledInherited: ["github"],
};
describe("mcpStatus", () => {
  it("reads the list a resolve kept, and none as empty", () => {
    expect(mcpStatus({ mcpServers: list })).toEqual({ ok: true, list });
    expect(startList({})).toEqual({ servers: [], enabledInherited: [] });
    expect(mcpFingerprint({})).toBeNull();
  });

  it("starts none of a paused or malformed list, and says why", () => {
    for (const config of [
      { mcpServers: list, mcpPaused: NOT_OWNERS },
      { mcpServers: { servers: [{ name: "x" }], enabledInherited: [] } },
    ]) {
      expect(mcpStatus(config).ok).toBe(false);
      expect(startList(config, ["github"])).toEqual({
        servers: [],
        enabledInherited: [],
      });
      expect(mcpPaused(config)).toBe(true);
      expect(mcpFingerprint(config)).toBe("paused");
    }
    expect(mcpPaused({ mcpServers: list })).toBe(false);
  });

  it("fingerprints only the list, so other settings don't restart it", () => {
    expect(mcpFingerprint({ mcpServers: list, model: "a" })).toBe(
      mcpFingerprint({ mcpServers: list, model: "b" }),
    );
    expect(mcpFingerprint({ mcpServers: list })).not.toBe(
      mcpFingerprint({ mcpServers: { ...list, enabledInherited: [] } }),
    );
  });
});

describe("launch", () => {
  it("leaves out turned-off servers and names the harness already has", () => {
    expect(launchList(list, ["docs", "github"])).toEqual({
      servers: [],
      enabledInherited: ["github"],
    });
    expect(launchList(list).servers.map((s) => s.name)).toEqual(["docs"]);
    expect(launchList(list).enabledInherited).toEqual([]);
  });

  it("gives Claude Code only references to values", () => {
    expect(claudeServers(launchList(list))).toEqual({
      docs: {
        type: "stdio",
        command: "docs-mcp",
        args: ["--quiet"],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands it
        env: { TOKEN: "${BUZZMCP_00000000000000AA_544F4B454E}" },
      },
    });
  });

  it("keeps every server's and name's values apart", () => {
    const slot = "00000000000000aa";
    expect(envName(slot, "a_b")).not.toBe(envName(slot, "a-b"));
    expect(envName(slot, "token")).not.toBe(envName(slot, "TOKEN"));
    expect(envName(slot, "x")).not.toBe(envName("00000000000000bb", "x"));
    expect(envName(slot, "a".repeat(48))).toMatch(/^BUZZMCP_[0-9A-F_]{1,120}$/);
    expect(newSlot([])).toMatch(/^[0-9a-f]{16}$/);
  });

  it("takes from the form only what a launch accepts", () => {
    const [docs] = list.servers;
    expect(isServer(docs)).toBe(true);
    expect(isServer({ ...list.servers[1], url: "https://" })).toBe(false);
    expect(isServer({ ...docs, command: "  " })).toBe(false);
    expect(isServer({ ...docs, env: ["A", "A"] })).toBe(false);
    expect(isServer({ ...docs, slot: "x" })).toBe(false);
  });
});

describe("start failures", () => {
  it("keeps only the agent's own servers, each reason safe to show", () => {
    const changed: number[] = [];
    const stop = subscribeMcpFailures(() => changed.push(1));
    const told = reportMcpFailures(
      "agent",
      list,
      {
        docs: `MCP client for \`docs\` failed to start: MCP startup failed: bad\ntoken s3cret ${"x".repeat(200)}`,
        github: "inherited",
        buzz: "Buzz's own",
      },
      { [envName("00000000000000aa", "TOKEN")]: "s3cret" },
    );
    expect(Object.keys(told)).toEqual(["docs"]);
    expect(told.docs).toMatch(/^bad token \[redacted\] x+…$/);
    expect(told.docs).toHaveLength(160);
    expect(mcpFailures("agent")).toEqual(told);
    expect(mcpFailureNote(told)).toContain(`docs (${told.docs})`);
    expect(mcpFailureNote({})).toBe("");
    clearMcpFailures("agent");
    expect(mcpFailures("agent")).toEqual({});
    expect(changed).toHaveLength(2);
    stop();
  });
});

it("stops waiting at the time limit for servers that never settle", async () => {
  vi.useFakeTimers();
  try {
    let settled = false;
    const waiting = untilMcpSettled(() => true).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(MCP_SETTLE_MS);
    await waiting;
    expect(settled).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("stops waiting for servers to settle as soon as the turn is given up", async () => {
  const abort = new AbortController();
  const started = Date.now();
  const waiting = untilMcpSettled(
    () => new Promise<boolean>(() => {}),
    abort.signal,
  );
  setTimeout(() => abort.abort(new Error("gone")), 20);
  await expect(waiting).rejects.toThrow("gone");
  expect(Date.now() - started).toBeLessThan(1_000);
});
