// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "../../features/relay/session";
import { relayGifRequests } from "../../features/relay/gifs";
import { createAddEmoji } from "./add-emoji";
import { EmojiMenuRow } from "./EmojiMenuRow";
import { createGifShortcut } from "./gif-shortcut";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the GIF shortcut while emoji is folded into the menu, opening on GIFs and holding the fold", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(relayGifRequests, "supports").mockResolvedValue(true);
  const form = document.createElement("form");
  const more = document.createElement("button");
  form.append(more);
  document.body.append(form);
  const released = vi.fn();
  const hold = vi.fn(() => released);
  const gifShortcut = createGifShortcut();
  const owner = createRelaySession(null);
  try {
    render(
      <EmojiMenuRow
        Row={({ label }) => <span>{label}</span>}
        anchor={() => more}
        hold={hold}
        session={owner.session}
        scope={`https://example.test:${"ab".repeat(32)}`}
        disabled={false}
        insertText={() => true}
        focus={() => {}}
        gifShortcut={gifShortcut}
        addEmoji={createAddEmoji()}
      />,
    );
    expect(screen.getByText("Emoji and GIFs")).toBeInTheDocument();
    expect(gifShortcut.available()).toBe(true);
    act(() => gifShortcut.run());
    expect(hold).toHaveBeenCalledOnce();
    expect(
      await screen.findByRole("tab", { name: "GIF", selected: true }),
    ).toBeInTheDocument();
  } finally {
    owner.dispose?.();
    form.remove();
  }
});

it("offers GIFs when the picker opens from the menu row", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // Emoji Mart, on the tab the row opens, watches its rows.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(relayGifRequests, "supports").mockResolvedValue(true);
  const form = document.createElement("form");
  const more = document.createElement("button");
  form.append(more);
  document.body.append(form);
  const owner = createRelaySession(null);
  try {
    render(
      <EmojiMenuRow
        Row={({ label, onSelect }) => (
          <button type="button" onClick={() => onSelect?.({ keyboard: false })}>
            {label}
          </button>
        )}
        anchor={() => more}
        hold={() => () => {}}
        session={owner.session}
        scope={`https://example.test:${"ab".repeat(32)}`}
        disabled={false}
        insertText={() => true}
        focus={() => {}}
        gifShortcut={createGifShortcut()}
        addEmoji={createAddEmoji()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Emoji and GIFs" }));
    expect(
      await screen.findByRole("tab", { name: "GIF", selected: false }),
    ).toBeInTheDocument();
  } finally {
    owner.dispose?.();
    form.remove();
  }
});
