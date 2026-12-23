// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bitties, apply, bitties, bittyImage } from ".";
import { bittySeed } from "./generated-avatars";

const failing = new Set<string>();
const drawn: string[] = [];
vi.mock("./generated-avatars", async (actual) => ({
  ...(await actual<typeof import("./generated-avatars")>()),
  paintBitty: () => true,
  randomBittySeed: () => "f".repeat(32),
  bittyFile: async (seed: string) => {
    drawn.push(seed);
    if (failing.has(seed)) throw new Error("no canvas");
    return new File([seed], "avatar.png", { type: "image/png" });
  },
}));

beforeEach(() => {
  failing.clear();
  drawn.length = 0;
});
afterEach(cleanup);

/** Mounts Bitties as the picker does: `choose` sets `seed` at once, and the
 * picture is the host's business, through `image`. */
function mount(initial: { name: string; disabled?: boolean }) {
  const calls: string[] = [];
  let rename: (name: string) => void = () => {};
  let lock: (disabled: boolean) => void = () => {};
  function Host() {
    const [name, setName] = useState(initial.name);
    const [disabled, setDisabled] = useState(initial.disabled ?? false);
    const [seed, setSeed] = useState<string | undefined>();
    rename = setName;
    lock = setDisabled;
    return (
      <Bitties
        name={name}
        seed={seed}
        disabled={disabled}
        choose={(next) => {
          if (disabled) return;
          calls.push(next);
          setSeed(next);
        }}
      />
    );
  }
  render(<Host />);
  return {
    calls,
    rename: (name: string) => act(() => rename(name)),
    lock: (disabled: boolean) => act(() => lock(disabled)),
  };
}
const lockButton = () =>
  screen.getByRole("button", {
    name: "Keep this avatar when the name changes",
  });

it("registers one Bitties avatar source that draws with image", () => {
  const registerAvatarSource = vi.fn();
  apply({ agents: { registerAvatarSource } } as never);
  expect(registerAvatarSource).toHaveBeenCalledWith(bitties);
  expect(bitties).toMatchObject({
    id: "bitties",
    title: "Bitties",
    image: bittyImage,
  });
});

it("chooses the name's Bitty and follows the name until pinned", async () => {
  const host = mount({ name: "Ada" });
  expect(host.calls).toEqual([`name:${bittySeed("Ada")}`]);
  host.rename("Ada L");
  expect(host.calls.at(-1)).toBe(`name:${bittySeed("Ada L")}`);

  await userEvent.click(lockButton());
  expect(lockButton()).toHaveAttribute("aria-pressed", "true");
  expect(host.calls.at(-1)).toBe(`pin:${bittySeed("Ada L")}`);
  const pinned = host.calls.length;
  host.rename("Grace");
  expect(host.calls).toHaveLength(pinned);

  // Unlocking follows the current name again.
  await userEvent.click(lockButton());
  expect(host.calls.at(-1)).toBe(`name:${bittySeed("Grace")}`);
  // Only the host draws: the component never encodes.
  expect(drawn).toEqual([]);
});

it("keeps a pin made just before the name changes", async () => {
  // The seed is the pick from the moment it is chosen, so a rename right
  // after a click can't send the name's Bitty over the pinned one.
  const host = mount({ name: "Ada" });
  const third = bittySeed("Ada", "v3");
  await userEvent.click(screen.getByRole("button", { name: "Bitty 3" }));
  host.rename("Ada Lovelace");
  expect(host.calls).toEqual([`name:${bittySeed("Ada")}`, `pin:${third}`]);
  await userEvent.click(screen.getByRole("button", { name: "Shuffle" }));
  host.rename("Grace");
  expect(host.calls.at(-1)).toBe(`pin:${"f".repeat(32)}`);
});

it("never sends the same pick again when a Save unlocks it", () => {
  const host = mount({ name: "Ada" });
  host.lock(true);
  host.lock(false);
  expect(host.calls).toEqual([`name:${bittySeed("Ada")}`]);
});

it("pins a variant or a shuffle from the strip", async () => {
  const host = mount({ name: "Ada" });
  const third = bittySeed("Ada", "v3");
  await userEvent.click(screen.getByRole("button", { name: "Bitty 3" }));
  expect(screen.getByRole("button", { name: "Bitty 3" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(host.calls.at(-1)).toBe(`pin:${third}`);

  await userEvent.click(screen.getByRole("button", { name: "Shuffle" }));
  expect(host.calls.at(-1)).toBe(`pin:${"f".repeat(32)}`);
  expect(screen.getByRole("button", { name: "Bitty 3" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

it("makes the strip one Tab stop moved by arrows, Home and End", async () => {
  mount({ name: "Ada" });
  const strip = screen.getByRole("group", { name: "Bitties for this name" });
  const options = Array.from(strip.querySelectorAll("button"));
  expect(options).toHaveLength(12);
  expect(options.filter((option) => option.tabIndex === 0)).toEqual([
    options[0],
  ]);
  options[0]?.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(options[1]).toHaveFocus();
  await userEvent.keyboard("{End}");
  expect(options[11]).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  expect(options[11]).toHaveFocus();
  await userEvent.keyboard("{Home}");
  expect(options[0]).toHaveFocus();
  expect(options[0]?.tabIndex).toBe(0);
  expect(options[11]?.tabIndex).toBe(-1);
});

it("waits while disabled and follows the name once enabled", () => {
  const host = mount({ name: "Ada", disabled: true });
  expect(host.calls).toEqual([]);
  for (const button of screen.getAllByRole("button"))
    expect(button).toBeDisabled();
  host.rename("Grace");
  host.lock(false);
  expect(host.calls).toEqual([`name:${bittySeed("Grace")}`]);
});

it("draws a followed or pinned seed's Bitty as a PNG", async () => {
  const seed = bittySeed("Ada");
  const named = await bittyImage(`name:${seed}`);
  const pinned = await bittyImage(`pin:${seed}`);
  expect(named).toBeInstanceOf(File);
  expect(await (named as File).text()).toBe(seed);
  expect(await (pinned as File).text()).toBe(seed);
  expect(drawn).toEqual([seed, seed]);
});

it("rejects with its own message when a Bitty can't be drawn", async () => {
  failing.add(bittySeed("Ada"));
  await expect(bittyImage(`name:${bittySeed("Ada")}`)).rejects.toThrow(
    "Couldn't draw this Bitty. Try another.",
  );
  // A seed it never gave is refused without drawing.
  await expect(bittyImage("other")).rejects.toThrow(
    "Couldn't draw this Bitty. Try another.",
  );
  await expect(bittyImage("pin:")).rejects.toThrow("Couldn't draw");
  expect(drawn).toEqual([bittySeed("Ada")]);
});
