// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";

afterEach(cleanup);

// The portal attaches the popup a few commits after opening. A close inside
// that window must still unmount, or the closed backdrop keeps taking clicks.
test.each([0, 1, 2])(
  "a dialog closed %i commits after it opens still unmounts",
  async (commits) => {
    let flash = () => {};
    function Example() {
      const [open, setOpen] = useState(false);
      const [closeIn, setCloseIn] = useState(-1);
      flash = () => {
        setCloseIn(commits);
        setOpen(true);
      };
      useEffect(() => {
        if (!open || closeIn < 0) return;
        if (closeIn > 0) {
          setCloseIn(closeIn - 1);
          return;
        }
        setCloseIn(-1);
        setOpen(false);
      }, [open, closeIn]);
      return <Dialog open={open} onOpenChange={setOpen} title="Settings" />;
    }
    render(<Example />);

    act(() => flash());

    await waitFor(() => {
      expect(document.querySelector(".buzz-dialog-backdrop")).toBeNull();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);
