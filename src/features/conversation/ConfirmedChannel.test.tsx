// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SheetRevealContext } from "../messages/sheet-reveal";
import {
  createRecovery,
  RECOVERY_NOTICE_DELAY_MS,
  type RecoverySource,
} from "../relay/recovery";
import { ConfirmedChannel } from "./ConfirmedChannel";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// A quick-opening sheet stays hidden until its content reports ready. A
// roster read that recovery keeps retrying never settles, so the recovery
// line has to reveal the sheet or it is drawn where nobody sees it.
it("reveals a quick sheet once the recovery line shows under the placeholders", async () => {
  vi.useFakeTimers();
  const source: RecoverySource = {
    status: () => "failed",
    subscribe: () => () => {},
    retry() {},
  };
  const recovery = createRecovery([source]);
  const session = {
    recovery,
    viewer: "viewer",
    live: {
      subscribe: () => () => {},
      snapshot: () => ({ roster: { state: "error", transient: true } }),
    },
    channels: {
      subscribeList: () => () => {},
      list: () => LIST,
    },
  } as unknown as Parameters<typeof ConfirmedChannel>[0]["session"];
  const ready = vi.fn();
  render(
    <SheetRevealContext.Provider value={{ ready, placeholder() {} }}>
      <ConfirmedChannel
        session={session}
        view="thread"
        channelId="channel"
        channel={undefined}
      >
        {() => null}
      </ConfirmedChannel>
    </SheetRevealContext.Provider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS - 1));
  expect(ready).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(ready).toHaveBeenCalled();
  expect(
    screen.getByText(
      "Buzz is having trouble connecting. Retrying automatically.",
    ),
  ).toBeVisible();
  recovery.dispose();
});

const LIST = { status: "error", channels: [] };
