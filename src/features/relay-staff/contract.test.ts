import { describe, expect, it } from "vitest";
import { commandLabel, commandSummary } from "./contract";

const PK = "ab".repeat(32);

describe("commandSummary", () => {
  it("names the roster and backfill commands this app proposes", () => {
    const name = (pubkey: string) => (pubkey === PK ? "Ada" : pubkey);
    expect(
      commandSummary(
        { kind: "operator_upsert", intent: { pubkey: PK, role: "moderator" } },
        name,
      ),
    ).toBe("Make Ada moderator");
    expect(
      commandSummary({ kind: "operator_remove", intent: { pubkey: PK } }, name),
    ).toBe("Remove Ada from staff");
    expect(
      commandSummary({ kind: "backfill_start", intent: { id: "notes" } }),
    ).toBe("Start backfill notes");
    expect(
      commandSummary({ kind: "signer_mode", intent: { signers: 2 } }),
    ).toBe("Require a second operator's approval");
  });

  it("shows unknown kinds and malformed intents as their raw intent", () => {
    expect(commandSummary({ kind: "future_kind", intent: { a: 1 } })).toBe(
      '{"a":1}',
    );
    expect(commandSummary({ kind: "operator_remove", intent: {} })).toBe("{}");
    expect(commandLabel("future_kind")).toBe("future_kind");
    expect(commandLabel("backfill_start")).toBe("Start backfill");
  });
});
