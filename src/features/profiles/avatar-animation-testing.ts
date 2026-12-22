import { vi } from "vitest";

/** jsdom has no object URLs; each play of an animated avatar opens one.
 * Returns the URLs opened, in order. */
export function stubAnimationPlays() {
  const opened: string[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:avatar-play-${opened.length + 1}`;
    opened.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return opened;
}
