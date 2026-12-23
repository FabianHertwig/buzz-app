// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Activity, useCallback, useState } from "react";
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

it("offers GIFs from the menu row and stays open when the page returns wider", async () => {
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
  const gifShortcut = createGifShortcut();
  const addEmoji = createAddEmoji();
  function Toolbar({ wide }: { wide: boolean }) {
    const [holds, setHolds] = useState(0);
    const hold = useCallback(() => {
      setHolds((count) => count + 1);
      return () => setHolds((count) => count - 1);
    }, []);
    if (wide && !holds) return null;
    return (
      <EmojiMenuRow
        Row={({ label, onSelect }) => (
          <button type="button" onClick={() => onSelect?.({ keyboard: false })}>
            {label}
          </button>
        )}
        anchor={() => more}
        hold={hold}
        session={owner.session}
        scope={`https://example.test:${"ab".repeat(32)}`}
        disabled={false}
        insertText={() => true}
        focus={() => {}}
        gifShortcut={gifShortcut}
        addEmoji={addEmoji}
      />
    );
  }
  const view = (mode: "visible" | "hidden", wide = false) => (
    <Activity mode={mode}>
      <Toolbar wide={wide} />
    </Activity>
  );
  try {
    const { rerender } = render(view("visible"));
    fireEvent.click(screen.getByRole("button", { name: "Emoji and GIFs" }));
    expect(
      await screen.findByRole("tab", { name: "GIF", selected: false }),
    ).toBeInTheDocument();
    rerender(view("hidden"));
    rerender(view("visible"));
    rerender(view("visible", true));
    expect(
      await screen.findByRole("dialog", { name: "Emoji picker" }),
    ).toBeVisible();
  } finally {
    owner.dispose?.();
    form.remove();
  }
});
