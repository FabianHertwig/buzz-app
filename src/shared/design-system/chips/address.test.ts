import { describe, expect, it } from "vitest";

import { chipAddressKey } from "./address";

describe("chip address", () => {
  /**
   * The property the whole model exists for. Two identities that share a
   * display name are different addresses, and nothing about the name enters
   * the comparison — so there is no same-name collision to disambiguate and no
   * need to write an identity into visible text.
   */
  it("distinguishes two identities that share a display name", () => {
    const first = { kind: "person" as const, id: "pk-morgan-1" };
    const second = { kind: "person" as const, id: "pk-morgan-2" };

    expect(chipAddressKey(first)).not.toBe(chipAddressKey(second));
  });

  it("keeps kinds apart even when an id repeats across them", () => {
    const person = { kind: "person" as const, id: "shared-id" };
    const agent = { kind: "agent" as const, id: "shared-id" };

    expect(chipAddressKey(person)).not.toBe(chipAddressKey(agent));
  });
});
