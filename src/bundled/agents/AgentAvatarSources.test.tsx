// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { stubAvatarBrowserApis } from "../../features/agents/avatar-testing";
stubAvatarBrowserApis();
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { type ComponentProps, createRef, lazy, useState } from "react";
import type {
  Agent,
  AgentAvatarSource,
  Agents,
  RegisteredAgentAvatarSource,
} from "../../features/agents/service";
import { uploadAvatar } from "../../features/profiles/avatar-upload";
import { AgentIdentityDialog } from "./AgentIdentityDialog";
import {
  AgentAvatarPicker,
  type AvatarSelection,
  PICK_WAIT_MS,
} from "./AgentAvatarPicker";

vi.mock("../../features/profiles/avatar-upload", async (actual) => ({
  ...(await actual<typeof import("../../features/profiles/avatar-upload")>()),
  uploadAvatar: vi.fn(),
}));

HTMLImageElement.prototype.decode = () => Promise.resolve();
afterEach(() => {
  cleanup();
  vi.mocked(uploadAvatar).mockReset();
});

const picture = "https://images.example/current.png";
const png = (bytes = "png") => new Blob([bytes], { type: "image/png" });
type Choose = ComponentProps<AgentAvatarSource["component"]>["choose"];
type Draw = (seed: string) => Promise<Blob | string>;
/** A render the test settles. */
function later() {
  let resolve: (image: Blob | string) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<Blob | string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
/** The preview shows the picture drawn from these bytes. */
const showing = (bytes: string) =>
  document.querySelector(`img[src="data:image/png;base64,${btoa(bytes)}"]`);

/** One source whose picture for a seed is `draw(seed)`: by default a PNG
 * holding the seed's own text. */
function faces() {
  let choose: Choose = () => {};
  let draw: Draw = async (seed) => png(seed);
  const image = vi.fn((seed: string) => draw(seed));
  const names: string[] = [];
  const source: RegisteredAgentAvatarSource = Object.freeze({
    id: "faces",
    key: "buzz.faces/faces",
    pluginId: "buzz.faces",
    revision: "bundled",
    title: "Faces",
    icon: <svg />,
    image,
    component: (props) => {
      choose = props.choose;
      names.push(props.name);
      return (
        <>
          <button
            type="button"
            disabled={props.disabled}
            onClick={() => props.choose("red")}
          >
            Red face {props.seed ?? ""}
          </button>
          <button
            type="button"
            disabled={props.disabled}
            onClick={() => props.choose("blue")}
          >
            Blue face
          </button>
        </>
      );
    },
  });
  return {
    source,
    image,
    names,
    setDraw: (next: Draw) => {
      draw = next;
    },
    choose: (seed: unknown) => act(() => choose(seed as string)),
  };
}

function setup() {
  const made = faces();
  let sources: readonly RegisteredAgentAvatarSource[] = [made.source];
  const listeners = new Set<() => void>();
  const setSources = (next: readonly RegisteredAgentAvatarSource[]) =>
    act(() => {
      sources = next;
      for (const listener of listeners) listener();
    });
  /** The registry changes; its listeners hear of it later. */
  const unannounced = (next: readonly RegisteredAgentAvatarSource[]) => {
    sources = next;
  };
  const agents = {
    save: vi.fn(async () => {}),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    avatarSources: () => sources,
    memberships: () => [],
  } as unknown as Agents & { save: ReturnType<typeof vi.fn> };
  const onClose = vi.fn();
  render(
    <AgentIdentityDialog
      agent={
        {
          key: "a".repeat(64),
          pubkey: "a".repeat(64),
          name: "  Ada\u3000 Lovelace ",
          picture,
          relay: "https://a.example",
          place: "here",
        } as Agent
      }
      agents={agents}
      onClose={onClose}
      finalFocus={createRef()}
    />,
  );
  return {
    ...made,
    agents,
    onClose,
    setSources,
    unannounced,
    user: userEvent.setup(),
    save: () => screen.getByRole("button", { name: "Save changes" }),
  };
}

it("shows a source as a tab and saves its pick as an ordinary uploaded image", async () => {
  const { agents, onClose, user, save, names, image } = setup();
  vi.mocked(uploadAvatar).mockResolvedValueOnce("https://images.example/face");
  expect(save()).toBeDisabled();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  // The host normalizes the name the source sees.
  expect(names.at(-1)).toBe("Ada Lovelace");
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  // The seed is the pick at once; its picture follows.
  expect(
    screen.getByRole("button", { name: "Red face red" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(showing("red")).not.toBeNull());
  await user.click(save());
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: "https://images.example/face",
    }),
  );
  const [file, community] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(file?.type).toBe("image/png");
  expect(await file?.text()).toBe("red");
  expect(community).toBe("https://a.example");
  // One render, shared by the preview and Save.
  expect(image).toHaveBeenCalledExactlyOnceWith("red");
  expect(onClose).toHaveBeenCalledOnce();
});

it("leaves the avatar unchanged on a source's tab until it picks", async () => {
  const { user, save } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  // Nothing picked yet: Save stays off and Remove avatar stays for the
  // agent's own picture.
  expect(save()).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Remove avatar" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  expect(save()).toBeEnabled();
});

it("removes the avatar at once while a pick is still drawing", async () => {
  const { user, save, agents, setDraw, image } = setup();
  const stuck = later();
  setDraw(() => stuck.promise);
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await user.click(screen.getByRole("button", { name: "Remove avatar" }));
  const started = Date.now();
  await user.click(save());
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: null,
    }),
  );
  // Save never waited on the abandoned pick.
  expect(Date.now() - started).toBeLessThan(PICK_WAIT_MS / 2);
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(image).toHaveBeenCalledOnce();
});

it("keeps a pick through its source's removal, so Save retries the same bytes", async () => {
  const { agents, user, save, setSources } = setup();
  vi.mocked(uploadAvatar)
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValueOnce("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  await user.click(save());
  expect(await screen.findByRole("alert")).toHaveTextContent("Upload failed");
  setSources([]);
  // The tab, its icon and controls go; the failed Save's pick stays.
  expect(
    screen.queryByRole("button", { name: /Red face/ }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "Faces" })).not.toBeInTheDocument();
  expect(screen.getByText(/source is off/)).toBeInTheDocument();
  await user.click(save());
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: "https://images.example/face",
    }),
  );
  const [first] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  const [second] = vi.mocked(uploadAvatar).mock.calls[1] ?? [];
  expect(await second?.text()).toBe(await first?.text());
});

it("restores the saved avatar, Save off, when a source goes before a pick", async () => {
  const { user, save, setSources } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  screen.getByRole("button", { name: /Red face/ }).focus();
  setSources([]);
  await waitFor(() =>
    expect(
      screen.queryByRole("tab", { name: "Faces" }),
    ).not.toBeInTheDocument(),
  );
  expect(save()).toBeDisabled();
  const selected = screen.getByRole("tab", { name: "Upload image" });
  expect(selected).toHaveAttribute("aria-selected", "true");
  // Focus inside the vanished tab returns to the selected tab.
  expect(selected).toHaveFocus();
});

it("clears a failed pick's alert when its source goes", async () => {
  const { user, setSources, setDraw } = setup();
  setDraw(async () => {
    throw new Error("Couldn't draw this face.");
  });
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't draw this face.",
  );
  setSources([]);
  await waitFor(() =>
    expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
  );
});

it("keeps a failed upload's alert when a source's render lands after it", async () => {
  const { user, setDraw } = setup();
  const held = later();
  setDraw(() => held.promise);
  vi.mocked(uploadAvatar).mockRejectedValueOnce(new Error("Upload failed"));
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  // A photo uploads while the face still renders, and fails.
  await user.upload(
    screen.getByLabelText("Upload an image"),
    new File(["image"], "image.png", { type: "image/png" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Upload failed");
  await act(async () => held.resolve(png("red")));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  expect(screen.getByRole("alert")).toHaveTextContent("Upload failed");
});

it("shows a failed pick's alert only while that pick is selected", async () => {
  const { user, setDraw } = setup();
  setDraw(async () => {
    throw new Error("Couldn't draw this face.");
  });
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't draw this face.",
  );
  await user.click(screen.getByRole("tab", { name: "Gloopies" }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // Back on its tab, the failed pick is selected again and says why.
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't draw this face.",
  );
  // Remove avatar replaces the draft from outside the picker.
  await user.click(screen.getByRole("button", { name: "Remove avatar" }));
  await waitFor(() =>
    expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
  );
});

it("uploads nothing when the registry drops the source before the picker hears of it", async () => {
  const { user, save, agents, setSources, unannounced } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  fireEvent.click(save());
  // While Save reads the landed render, the registry lets go of its source;
  // React hears of it only after Save settles.
  unannounced([]);
  await waitFor(() =>
    expect(
      screen.queryByRole("alert") ?? vi.mocked(uploadAvatar).mock.calls[0],
    ).toBeTruthy(),
  );
  setSources([]);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This avatar's source is off. Choose another avatar.",
  );
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
});

it("ignores an invalid, late or locked pick", async () => {
  const { user, save, setSources, choose, source, setDraw, image } = setup();
  setDraw(async () => new Blob(["text"], { type: "text/plain" }));
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  choose("text");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Choose a PNG, JPEG, GIF or WebP image under 380 KiB.",
  );
  choose("x".repeat(257));
  expect(await screen.findByRole("alert")).toHaveTextContent(/invalid seed/);
  choose("");
  choose(7);
  expect(image).toHaveBeenCalledExactlyOnceWith("text");
  setSources([]);
  await waitFor(() => expect(save()).toBeDisabled());
  choose("red");
  // A re-enabled source is a fresh registration; the old one stays fenced.
  setSources([{ ...source }]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(save()).toBeDisabled();
  expect(image).toHaveBeenCalledOnce();
});

/** Each alert on screen: "invalid" for the invalid-seed one, else its text.
 * The picker and the dialog may both show the same failure. */
const alerts = () => [
  ...new Set(
    screen
      .queryAllByRole("alert")
      .map((alert) =>
        /invalid seed/.test(alert.textContent ?? "")
          ? "invalid"
          : (alert.textContent ?? ""),
      ),
  ),
];

it("makes an invalid seed the pick: an older render landing later never clears it or saves", async () => {
  const { user, save, agents, setDraw, choose } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  const red = later();
  setDraw(() => red.promise);
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  choose("");
  await waitFor(() => expect(alerts()).toEqual(["invalid"]));
  await act(async () => red.resolve(png("red")));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(alerts()).toEqual(["invalid"]);
  expect(showing("red")).toBeNull();
  await user.click(save());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(alerts()).toEqual(["invalid"]);
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
  // A valid pick after it saves normally.
  setDraw(async (seed) => png(seed));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await waitFor(() => expect(showing("blue")).not.toBeNull());
  await user.click(save());
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: "https://images.example/face",
    }),
  );
  expect(uploadAvatar).toHaveBeenCalledOnce();
  expect(await vi.mocked(uploadAvatar).mock.calls[0]?.[0].text()).toBe("blue");
});

it("retires a failed Save's kept file when a newer seed is invalid, then saves the next valid pick", async () => {
  const { user, save, agents, choose } = setup();
  vi.mocked(uploadAvatar)
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValueOnce("https://images.example/blue");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  await user.click(save());
  await waitFor(() => expect(alerts()).toContain("Upload failed"));
  choose("");
  await waitFor(() => expect(alerts()).toEqual(["invalid"]));
  // Save refuses with the validation error; the kept red file never retries.
  await user.click(save());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(alerts()).toEqual(["invalid"]);
  expect(uploadAvatar).toHaveBeenCalledOnce();
  expect(agents.save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await waitFor(() => expect(showing("blue")).not.toBeNull());
  await user.click(save());
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: "https://images.example/blue",
    }),
  );
  expect(uploadAvatar).toHaveBeenCalledTimes(2);
  expect(await vi.mocked(uploadAvatar).mock.calls[1]?.[0].text()).toBe("blue");
});

it("restores the previous choice and moves focus when a picked source goes before Save", async () => {
  const { user, save, setSources } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  screen.getByRole("tab", { name: "Faces" }).focus();
  setSources([]);
  await waitFor(() => expect(save()).toBeDisabled());
  expect(screen.queryByRole("tab", { name: "Faces" })).not.toBeInTheDocument();
  expect(screen.queryByText(/source is off/)).not.toBeInTheDocument();
  const selected = screen.getByRole("tab", { name: "Upload image" });
  expect(selected).toHaveAttribute("aria-selected", "true");
  // The focused tab itself went away; focus returns to the selected tab.
  expect(selected).toHaveFocus();
});

it("shows and saves only the newest pick, whatever order renders finish in", async () => {
  const { user, save, agents, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValueOnce("https://images.example/face");
  const renders = new Map<string, ReturnType<typeof later>>();
  setDraw((seed) => {
    const pending = later();
    renders.set(seed, pending);
    return pending.promise;
  });
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await act(async () => renders.get("blue")?.resolve(png("blue")));
  await waitFor(() => expect(showing("blue")).not.toBeNull());
  await act(async () => renders.get("red")?.resolve(png("red")));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The slower, older render never replaces the preview.
  expect(showing("red")).toBeNull();
  expect(showing("blue")).not.toBeNull();
  await user.click(save());
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
});

it("lets Save wait for the newest pick's render and upload what it shows", async () => {
  const { user, save, agents, setDraw, image } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  // Blue is picked, and Save starts before its render has landed.
  const blue = later();
  setDraw(() => blue.promise);
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await user.click(save());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(uploadAvatar).not.toHaveBeenCalled();
  await act(async () => blue.resolve(png("blue")));
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
  expect(showing("blue")).not.toBeNull();
  // Save shared the preview's render rather than drawing again.
  expect(image.mock.calls).toEqual([["red"], ["blue"]]);
});

it("drops a replaced pick's failure and waits for the newest", async () => {
  const { user, save, agents, choose, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  const old = later();
  const green = later();
  setDraw((seed) => (seed === "old" ? old.promise : green.promise));
  choose("old");
  choose("green");
  await user.click(save());
  await act(async () => old.reject(new Error("old pick failed")));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(uploadAvatar).not.toHaveBeenCalled();
  // A replaced pick's failure says nothing and doesn't stop Save.
  expect(screen.queryByText("old pick failed")).not.toBeInTheDocument();
  await act(async () => green.resolve(png("green")));
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("green");
});

it("refuses Save when the newest pick fails, then saves the next pick", async () => {
  const { user, save, agents, choose, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  const broken = later();
  setDraw(async (seed) => (seed === "broken" ? broken.promise : png(seed)));
  choose("broken");
  await user.click(save());
  await act(async () => broken.reject(new Error("Couldn't draw this face.")));
  // Save's refusal says why, once.
  await waitFor(() =>
    expect(screen.getAllByText("Couldn't draw this face.")).toHaveLength(1),
  );
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await user.click(save());
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
});

it("drops a failed Save's alert when its source goes and the avatar before returns", async () => {
  const { user, save, agents, choose, setDraw, setSources } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  const broken = later();
  setDraw(async (seed) => (seed === "broken" ? broken.promise : png(seed)));
  choose("broken");
  await user.click(save());
  await act(async () => broken.reject(new Error("Couldn't draw this face.")));
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't draw this face.",
    ),
  );
  setSources([]);
  await waitFor(() => expect(save()).toBeDisabled());
  // The face is gone with its source; its failure no longer applies.
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
});

it("refuses every Save after the newest pick fails, rather than saving the face from before", async () => {
  const { user, save, agents, choose, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  setDraw(async (seed) => {
    if (seed === "broken") throw new Error("Couldn't draw this face.");
    return png(seed);
  });
  choose("broken");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't draw this face.",
  );
  // The failure is already showing when Save is pressed, twice.
  for (let attempt = 0; attempt < 2; attempt++) {
    await user.click(save());
    await waitFor(() => expect(save()).toBeEnabled());
    expect(
      screen.getAllByText("Couldn't draw this face.").length,
    ).toBeGreaterThan(0);
  }
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
  // Another tab's avatar is what the preview shows, so it saves; back on
  // the source, its failure still stands.
  await user.click(screen.getByRole("tab", { name: "Gloopies" }));
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(save());
  await waitFor(() => expect(save()).toBeEnabled());
  expect(uploadAvatar).not.toHaveBeenCalled();
  // A pick that lands clears it.
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  await waitFor(() => expect(showing("blue")).not.toBeNull());
  await user.click(save());
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const files = vi.mocked(uploadAvatar).mock.calls.map(([file]) => file);
  expect(files).toHaveLength(1);
  expect(await files[0]?.text()).toBe("blue");
});

it.each([
  ["an Error with no message", () => new Error()],
  ["an Error with only spaces", () => new Error("   ")],
  ["no reason", () => undefined],
  ["an empty string", () => ""],
  ["a synchronous throw", "sync"],
])("refuses Save when the newest render fails with %s", async (_, reason) => {
  const { user, save, agents, choose, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  setDraw(
    reason === "sync"
      ? () => {
          throw new Error();
        }
      : () => Promise.reject((reason as () => unknown)()),
  );
  choose("blank");
  const pickError = "Choose a PNG, JPEG, GIF or WebP image under 380 KiB.";
  expect(await screen.findByRole("alert")).toHaveTextContent(pickError);
  await user.click(save());
  await waitFor(() => expect(save()).toBeEnabled());
  expect(screen.getAllByText(pickError).length).toBeGreaterThan(0);
  // Red is still shown, but it isn't the pick last made, so nothing saves.
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
});

it("saves another tab's avatar after a source's pick fails", async () => {
  const { user, save, agents, choose, setDraw } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  setDraw(() => Promise.reject(new Error("Couldn't draw this face.")));
  choose("broken");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't draw this face.",
  );
  await user.click(screen.getByRole("tab", { name: "Gloopies" }));
  await user.click(save());
  await waitFor(() => expect(agents.save).toHaveBeenCalledOnce());
  // The Gloopie shown is saved; the failed source's bytes never upload.
  expect(uploadAvatar).not.toHaveBeenCalled();
  const [, change] = agents.save.mock.calls[0] ?? [];
  expect(change.picture).not.toMatch(/^data:|images\.example\/face/);
});

it("keeps a pick still drawing when the file dialog is canceled", async () => {
  const { user, save, agents, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  const blue = later();
  setDraw(() => blue.promise);
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: "Blue face" }));
  // Upload image opens the file dialog; nothing is chosen there.
  await user.click(screen.getByRole("tab", { name: "Upload image" }));
  await act(async () => blue.resolve(png("blue")));
  await waitFor(() => expect(showing("blue")).not.toBeNull());
  await user.click(save());
  await waitFor(() => expect(agents.save).toHaveBeenCalled());
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
});

it("ends Save's wait at once when the source goes, without asking to choose there", async () => {
  const { user, save, agents, choose, setSources, setDraw } = setup();
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  setDraw(() => new Promise<Blob>(() => {}));
  choose("stuck");
  await user.click(save());
  const started = Date.now();
  setSources([]);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This avatar's source is off. Choose another avatar.",
  );
  expect(Date.now() - started).toBeLessThan(PICK_WAIT_MS / 2);
  expect(screen.queryByText(/Choose it again/)).not.toBeInTheDocument();
  expect(uploadAvatar).not.toHaveBeenCalled();
  expect(agents.save).not.toHaveBeenCalled();
});

it("rejects a pick the avatar previews could not show", async () => {
  const { user, choose, setDraw } = setup();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  setDraw(
    async () => new Blob([new Uint8Array(381 * 1024)], { type: "image/png" }),
  );
  choose("big");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Choose a PNG, JPEG, GIF or WebP image under 380 KiB.",
  );
  setDraw(async () => `data:image/png;base64,${"A".repeat(512 * 1024)}`);
  choose("long");
  expect(await screen.findByRole("alert")).toHaveTextContent("under 380 KiB");
});

it("starts a same-id replacement empty, even after a failed Save", async () => {
  const { user, save, setSources, source } = setup();
  vi.mocked(uploadAvatar).mockRejectedValueOnce(new Error("Upload failed"));
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  // An unsaved pick never passes to a new registration under the same id.
  setSources([{ ...source }]);
  await waitFor(() => expect(save()).toBeDisabled());
  expect(screen.getByRole("tab", { name: "Upload image" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  expect(screen.getByRole("button", { name: "Red face" })).toBeInTheDocument();
  // A failed Save's attempt stays, but never selects or seeds the replacement.
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  await user.click(save());
  expect(await screen.findByRole("alert")).toHaveTextContent("Upload failed");
  setSources([{ ...source }]);
  expect(screen.getByRole("tab", { name: "Faces" })).toHaveAttribute(
    "aria-selected",
    "false",
  );
  expect(screen.getByText(/source is off/)).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  expect(screen.getByRole("button", { name: "Red face" })).toBeInTheDocument();
});

it("keeps the attempt's preview when its source goes during the upload", async () => {
  const { user, save, setSources, agents } = setup();
  let land: (url: string) => void = () => {};
  vi.mocked(uploadAvatar).mockImplementationOnce(
    () => new Promise<string>((resolve) => (land = resolve)),
  );
  await user.click(screen.getByRole("tab", { name: "Faces" }));
  await user.click(screen.getByRole("button", { name: /Red face/ }));
  await waitFor(() => expect(showing("red")).not.toBeNull());
  await user.click(save());
  await waitFor(() => expect(uploadAvatar).toHaveBeenCalledOnce());
  setSources([]);
  // The tab goes at once; the preview stays what Save is writing.
  expect(screen.queryByRole("tab", { name: "Faces" })).not.toBeInTheDocument();
  expect(showing("red")).not.toBeNull();
  expect(document.querySelector(`img[src="${picture}"]`)).toBeNull();
  await act(async () => land("https://images.example/face"));
  await waitFor(() =>
    expect(agents.save).toHaveBeenCalledExactlyOnceWith("a".repeat(64), {
      picture: "https://images.example/face",
    }),
  );
});

/** A picker with one source whose picks the test makes, and Save's handle. */
function pickerHarness(source = faces()) {
  const sources = [source.source];
  const avatarRef = createRef<{
    prepare(destination: string | undefined): Promise<string>;
  }>();
  function Harness({
    community,
    open = true,
  }: {
    community: string;
    open?: boolean;
  }) {
    const [selection, setSelection] = useState<AvatarSelection>({
      kind: "image",
      picture,
    });
    return (
      <>
        <output>
          {selection.kind === "source" && selection.file ? "picked" : ""}
        </output>
        {open && (
          <AgentAvatarPicker
            name="Ada"
            selection={selection}
            disabled={false}
            community={community}
            sources={sources}
            onChange={setSelection}
            onBusyChange={() => {}}
            avatarRef={avatarRef}
          />
        )}
      </>
    );
  }
  const prepare = (destination: string) => {
    const ref = avatarRef.current;
    if (!ref) throw new Error("no picker");
    return ref.prepare(destination);
  };
  return { ...source, Harness, prepare };
}

it("refuses Save, without hanging, when a render stalls, and recovers on a new pick", async () => {
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  const { Harness, prepare, choose, setDraw, image } = pickerHarness();
  render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  choose("red");
  expect(await screen.findByText("picked")).toBeInTheDocument();
  const stuck = later();
  setDraw(() => stuck.promise);
  vi.useFakeTimers();
  try {
    choose("blue");
    const saving = prepare("https://a.example");
    const refused = expect(saving).rejects.toThrow(
      "Faces didn't finish this avatar. Choose it again, then save.",
    );
    await act(() => vi.advanceTimersByTimeAsync(PICK_WAIT_MS));
    await refused;
  } finally {
    vi.useRealTimers();
  }
  expect(uploadAvatar).not.toHaveBeenCalled();
  // A second Save with no new choice refuses too; it never sends red.
  await expect(act(() => prepare("https://a.example"))).rejects.toThrow(
    "Faces didn't finish this avatar. Choose it again, then save.",
  );
  expect(uploadAvatar).not.toHaveBeenCalled();
  // Choosing the same seed again draws it again, and that render saves.
  setDraw(async (seed) => png(seed));
  choose("blue");
  await waitFor(async () =>
    expect(await act(() => prepare("https://a.example"))).toBe(
      "https://images.example/face",
    ),
  );
  expect(image.mock.calls).toEqual([["red"], ["blue"], ["blue"]]);
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
  // The stalled render landing late changes nothing now.
  await act(async () => stuck.resolve(png("stale")));
  expect(showing("stale")).toBeNull();
});

it("clears a stall once the stalled render lands, since it is still the pick", async () => {
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  const { Harness, prepare, choose, setDraw } = pickerHarness();
  render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  const slow = later();
  setDraw(() => slow.promise);
  vi.useFakeTimers();
  try {
    choose("blue");
    const refused = expect(prepare("https://a.example")).rejects.toThrow(
      /didn't finish/,
    );
    await act(() => vi.advanceTimersByTimeAsync(PICK_WAIT_MS));
    await refused;
  } finally {
    vi.useRealTimers();
  }
  await act(async () => slow.resolve(png("blue")));
  expect(await screen.findByText("picked")).toBeInTheDocument();
  await expect(act(() => prepare("https://a.example"))).resolves.toBe(
    "https://images.example/face",
  );
  const [file] = vi.mocked(uploadAvatar).mock.calls[0] ?? [];
  expect(await file?.text()).toBe("blue");
});

it("draws a seed once: choosing it again keeps its render", async () => {
  const { Harness, choose, image } = pickerHarness();
  render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  choose("red");
  choose("red");
  expect(await screen.findByText("picked")).toBeInTheDocument();
  choose("red");
  expect(image).toHaveBeenCalledExactlyOnceWith("red");
});

it("leaves the draft alone when a render lands after the picker closes", async () => {
  const { Harness, choose, setDraw } = pickerHarness();
  const red = later();
  setDraw(() => red.promise);
  const view = render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  choose("red");
  view.rerender(<Harness community="https://a.example" open={false} />);
  await act(async () => red.resolve(png("red")));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText("picked")).toBeNull();
});

it("uploads a failed Save's file again to the community of each new Save", async () => {
  vi.mocked(uploadAvatar)
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValueOnce("https://images.example/b-face");
  const { Harness, prepare, choose, image } = pickerHarness();
  const view = render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  choose("red");
  expect(await screen.findByText("picked")).toBeInTheDocument();
  await expect(act(() => prepare("https://a.example"))).rejects.toThrow(
    "Upload failed",
  );
  // A fresh Save in B uploads the kept file to B; A's upload is never reused.
  view.rerender(<Harness community="https://b.example" />);
  await expect(act(() => prepare("https://b.example"))).resolves.toBe(
    "https://images.example/b-face",
  );
  const [first, second] = vi.mocked(uploadAvatar).mock.calls;
  expect(first?.[1]).toBe("https://a.example");
  expect(second?.[1]).toBe("https://b.example");
  expect(await second?.[0].text()).toBe(await first?.[0].text());
  expect(image).toHaveBeenCalledOnce();
});

it("uploads to the community Save names, not the one the picker shows", async () => {
  vi.mocked(uploadAvatar).mockResolvedValue("https://images.example/face");
  const { Harness, prepare, choose } = pickerHarness();
  const view = render(<Harness community="https://a.example" />);
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  choose("red");
  expect(await screen.findByText("picked")).toBeInTheDocument();
  view.rerender(<Harness community="https://b.example" />);
  await act(() => prepare("https://a.example"));
  expect(vi.mocked(uploadAvatar).mock.calls[0]?.[1]).toBe("https://a.example");
});

it("asks for a community on a source's tab when none is selected", async () => {
  const { Harness } = pickerHarness();
  render(<Harness community="" />);
  expect(
    screen.getByText("Select a community to use an emoji avatar."),
  ).not.toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  expect(
    screen.getByText("Select a community to use this avatar."),
  ).toBeVisible();
});

it("loads a lazy source inside its tab, keeping the picker on screen", async () => {
  const made = faces();
  let load: () => void = () => {};
  const loaded = new Promise<void>((resolve) => (load = resolve));
  let loadIcon: () => void = () => {};
  const iconLoaded = new Promise<void>((resolve) => (loadIcon = resolve));
  const component = lazy(async () => {
    await loaded;
    return { default: made.source.component };
  });
  const icon = lazy(async () => {
    await iconLoaded;
    return { default: () => <svg aria-label="Faces icon" /> };
  });
  const LazyIcon = icon;
  const { Harness } = pickerHarness({
    ...made,
    source: Object.freeze({ ...made.source, component, icon: <LazyIcon /> }),
  });
  render(<Harness community="https://a.example" />);
  // The icon loads inside its tab: the picker is on screen meanwhile.
  expect(screen.getByRole("tab", { name: "Gloopies" })).toBeInTheDocument();
  await act(async () => loadIcon());
  expect(await screen.findByLabelText("Faces icon")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: "Faces" }));
  // The component loads inside its tab: the tab is selected meanwhile, not
  // held back on the one before.
  expect(screen.getByRole("tab", { name: "Faces" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("button", { name: /Red face/ })).toBeNull();
  await act(async () => load());
  expect(
    await screen.findByRole("button", { name: /Red face/ }),
  ).toBeInTheDocument();
  expect(screen.getByLabelText("Faces icon")).toBeInTheDocument();
});
