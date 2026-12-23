import { expect, it, vi } from "vitest";
import {
  createConversationFocus,
  type FocusedConversation,
} from "./conversation-focus";

const scope = { viewer: "a".repeat(64), communityOrigin: "https://relay.test" };
const inView = (channelId: string): FocusedConversation => ({
  scope,
  channelId,
  pane: "main",
});

it("announces only real changes and ignores a replaced source's retirement", () => {
  const focus = createConversationFocus();
  const changed = vi.fn();
  focus.service.subscribe(changed);
  let shown = inView("alpha");
  const first = focus.publish({ focus: () => shown, openInSide: () => true });
  expect(focus.service.snapshot()).toEqual(inView("alpha"));
  expect(changed).toHaveBeenCalledTimes(1);
  // An equal value read again is not a change.
  shown = inView("alpha");
  first.changed();
  expect(changed).toHaveBeenCalledTimes(1);
  // A later page replaces it; the earlier one retiring leaves it in place.
  const open = vi.fn(() => true);
  const second = focus.publish({
    focus: () => inView("beta"),
    openInSide: open,
  });
  first.retire();
  first.changed();
  expect(focus.service.snapshot()).toEqual(inView("beta"));
  expect(changed).toHaveBeenCalledTimes(2);
  expect(focus.service.openInSide({ scope, channelId: "gamma" })).toBe(true);
  expect(open).toHaveBeenCalledWith("gamma");
  second.retire();
  expect(focus.service.snapshot()).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(3);
  expect(focus.service.openInSide({ scope, channelId: "gamma" })).toBe(false);
  expect(open).toHaveBeenCalledTimes(1);
});
