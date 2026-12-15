// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Contribution } from "../../plugins/contributions";
import type {
  LinkPreviewProps,
  LinkPreviewRenderer,
} from "../conversation/contracts";
import { noteClick, RailView, resizeByClick } from "./card-expansion";
import { LinkPreviews } from "./LinkPreviews";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("resizes a card only during the viewer's own click in it", () => {
  vi.useFakeTimers();
  expect(resizeByClick("card")).toBe(false);
  noteClick("card", { isTrusted: false });
  expect(resizeByClick("card")).toBe(false);
  noteClick("card", { isTrusted: true });
  expect(resizeByClick("other")).toBe(false);
  expect(resizeByClick("card")).toBe(true);
  vi.runAllTimers();
  expect(resizeByClick("card")).toBe(false);
});

const largeOnly = () => ({ large: { aspect: 16 / 9 } });
const sized = ({ url, size }: LinkPreviewProps) => (
  <span>{`${url} ${size}`}</span>
);
const chartRenderer = (
  component: LinkPreviewRenderer["component"],
  sizes: LinkPreviewRenderer["sizes"],
) =>
  ({
    id: "chart",
    title: "Charts",
    matches: () => true,
    component,
    rail: true,
    drafts: true,
    sizes,
    key: "chart",
    pluginId: "chart",
    revision: "1",
  }) as unknown as Contribution<LinkPreviewRenderer>;

const either = () => ({ small: true as const, large: { aspect: 1 } });
let views = 0;
/** A card that offers its viewer whichever switch the host passes. */
function switchable(result: { current: boolean | undefined }) {
  return ({ url, size, expand, collapse }: LinkPreviewProps) => (
    <button
      type="button"
      onClick={() => {
        result.current = (expand ?? collapse)?.();
      }}
    >
      {`${url} ${size} ${expand ? "expand" : collapse ? "collapse" : "fixed"}`}
    </button>
  );
}
const chart = (
  component: LinkPreviewRenderer["component"],
  sizes: LinkPreviewRenderer["sizes"] = either,
) => {
  const renderers = [chartRenderer(component, sizes)];
  return {
    links: [{ url: "https://chart.example/" }],
    registry: { snapshot: () => renderers, subscribe: () => () => {} },
    onOpenLink: () => true,
  };
};

it("offers a card that declared both sizes a switch only in a message list", () => {
  const result = { current: undefined as boolean | undefined };
  const preview = chart(switchable(result));
  const { rerender } = render(<LinkPreviews {...preview} messageId="m" />);
  expect(screen.getByRole("button").textContent).toBe(
    "https://chart.example/ small fixed",
  );
  rerender(
    <RailView value={`view${++views}`}>
      <LinkPreviews {...preview} />
    </RailView>,
  );
  expect(screen.getByRole("button").textContent).toBe(
    "https://chart.example/ small fixed",
  );
  rerender(
    <RailView value={`view${views}`}>
      <LinkPreviews {...preview} messageId="m" />
    </RailView>,
  );
  expect(screen.getByRole("button").textContent).toBe(
    "https://chart.example/ small expand",
  );
});

it("keeps a card's size when it asks to switch outside the viewer's click", () => {
  const result = { current: undefined as boolean | undefined };
  const { container } = render(
    <RailView value={`view${++views}`}>
      <LinkPreviews {...chart(switchable(result))} messageId="m" />
    </RailView>,
  );
  // Events a script dispatches are never trusted.
  fireEvent.click(screen.getByRole("button"));
  expect(result.current).toBe(false);
  expect(
    container.querySelector("[data-rail-slot]")?.getAttribute("data-rail-slot"),
  ).toBe("small");
});

it("offers no switch to a card that declared one size", () => {
  render(
    <RailView value={`view${++views}`}>
      <LinkPreviews
        {...chart(switchable({ current: undefined }), largeOnly)}
        messageId="m"
      />
    </RailView>,
  );
  expect(screen.getByRole("button").textContent).toBe(
    "https://chart.example/ large fixed",
  );
});

it("asks a renderer its sizes again when the message mounts, not as it redraws", () => {
  let large = false;
  const sizes = vi.fn(() => (large ? largeOnly() : { small: true as const }));
  const preview = chart(sized, sizes);
  const { rerender, unmount } = render(
    <LinkPreviews {...preview} messageId="m" />,
  );
  large = true;
  rerender(<LinkPreviews {...preview} messageId="m" />);
  expect(screen.getByText("https://chart.example/ small")).toBeTruthy();
  expect(sizes).toHaveBeenCalledTimes(1);
  unmount();
  render(<LinkPreviews {...preview} messageId="m" />);
  expect(screen.getByText("https://chart.example/ large")).toBeTruthy();
  expect(sizes).toHaveBeenCalledTimes(2);
});
