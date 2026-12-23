// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import { setClockPreference } from "../../shared/clock-preference";
import { ProfileInfoBento } from "./ProfileInfoBento";
it("shows shared time using the reader's clock and details preferences", () => {
  vi.useFakeTimers({ now: new Date("2026-01-15T15:41:30Z") });
  try {
    setClockPreference({ hourCycle: "h23", localTimeDetails: false });
    render(
      <ProfileInfoBento
        username="alice"
        about="About me"
        timeZone="Pacific/Kiritimati"
      />,
    );
    expect(
      screen.getByRole("button", { name: "Copy username" }),
    ).toHaveAccessibleDescription("alice");
    expect(screen.getByText(/05:41/)).toBeVisible();
    expect(screen.queryByText(/Kiritimati|ahead|behind/)).toBeNull();
    act(() => setClockPreference({ hourCycle: "h12", localTimeDetails: true }));
    expect(screen.getByText(/5:41.*AM/)).toBeVisible();
    expect(screen.getByText("Pacific/Kiritimati")).toBeVisible();
    expect(screen.getByText(/ahead/)).toBeVisible();
  } finally {
    cleanup();
    setClockPreference({ hourCycle: "system", localTimeDetails: true });
    vi.useRealTimers();
  }
});

it("reports username copy refusal and retry inside the same button", async () => {
  const user = userEvent.setup();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Denied"))
    .mockResolvedValueOnce(undefined);
  try {
    render(
      <ProfileInfoBento
        username="@alice"
        about={undefined}
        timeZone={undefined}
      />,
    );
    const button = screen.getByRole("button", { name: "Copy username" });
    await user.click(button);
    expect(button).toHaveTextContent("Couldn’t copy");
    await user.click(button);
    expect(write).toHaveBeenLastCalledWith("alice");
    expect(button).toHaveTextContent("Copied");
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    expect(button).toHaveAccessibleName("Copy username");
  } finally {
    write.mockRestore();
    cleanup();
  }
});
