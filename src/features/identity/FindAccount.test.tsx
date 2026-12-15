// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FindAccount } from "./FindAccount";
afterEach(cleanup);
const nothing = () => {};
it.each([
  [false, "Find my Buzz identity on this Mac"],
  [true, "Try again"],
])(
  "offers to check this Mac again only after that check failed (failed: %s)",
  (lookupFailed, label) => {
    render(
      <FindAccount
        legacy={false}
        busy={false}
        signingIn={false}
        // Another choice's failure doesn't relabel the Mac check.
        error="Your key could not be saved on this device."
        canFindOnMac
        lookupFailed={lookupFailed}
        onLegacy={nothing}
        onSignIn={nothing}
        onImport={nothing}
        onBack={nothing}
      />,
    );
    expect(
      screen.getByRole("button", { name: new RegExp(`^${label}`) }),
    ).toBeEnabled();
    // Nothing found: signing in leads, and the Mac check sits with the rest.
    const buttons = screen.getAllByRole("button");
    expect(
      buttons.findIndex((b) =>
        /^Sign in with Builderlab/.test(b.textContent ?? ""),
      ),
    ).toBeLessThan(buttons.findIndex((b) => b.textContent?.startsWith(label)));
  },
);
