// @vitest-environment jsdom
import { File } from "node:buffer";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import type { RelaySession } from "../relay/session";
import type { UploadedAttachment } from "../relay/attachments";
import type { ComposerCaptureProps } from "../conversation/contracts";
import {
  attachmentDraft,
  hasUnsavedAttachment,
  type AttachmentDraft,
  type DraftAttachment,
} from "./attachment-draft";
import {
  backgroundSendAtRisk,
  sendInBackground,
  useBackgroundUploads,
} from "./background-upload";
import { useVoiceCapture, voiceCaptureActive } from "./useVoiceCapture";

// The automatic app restart waits on these module-wide reads, so this file
// keeps them apart from other draft tests' leftover stores.

const note = () =>
  Object.defineProperty(new File(["notes"], "note.txt"), "size", {
    value: 5,
  }) as unknown as globalThis.File;
const descriptor: UploadedAttachment = {
  name: "note.txt",
  url: `https://relay.test/media/${"a".repeat(64)}.txt`,
  type: "text/plain",
  size: 5,
  sha256: "a".repeat(64),
};

function relay() {
  const uploads: {
    resolve: (value: UploadedAttachment) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const upload = vi.fn(
    () =>
      new Promise<UploadedAttachment>((resolve, reject) =>
        uploads.push({ resolve, reject }),
      ),
  );
  return {
    session: { attachments: { upload } } as unknown as RelaySession,
    uploads,
  };
}

afterEach(() => localStorage.clear());

it("counts a file the restart would lose until it is uploaded to a saved draft", async () => {
  const { session, uploads } = relay();
  const draft = attachmentDraft(session, "saved", "one", false, [
    "restart",
    "draft:one:files",
  ]);
  const unsubscribe = draft.subscribe(() => {});
  act(() => void draft.add([note()]));
  expect(hasUnsavedAttachment(session)).toBe(true);

  // A failed upload leaves the only copy in memory, waiting for Retry.
  await waitFor(() => expect(uploads).toHaveLength(1));
  await act(async () => uploads[0]?.reject(new Error("relay down")));
  expect(draft.snapshot()[0]?.status).toBe("error");
  expect(hasUnsavedAttachment(session)).toBe(true);

  act(() => draft.retry(draft.snapshot()[0]?.id ?? ""));
  await waitFor(() => expect(uploads).toHaveLength(2));
  await act(async () => uploads[1]?.resolve(descriptor));
  expect(draft.snapshot()[0]?.status).toBe("ready");
  expect(hasUnsavedAttachment(session)).toBe(false);
  unsubscribe();
  act(() => draft.clear());
});

it("keeps counting an uploaded file whose save to storage failed", async () => {
  const { session, uploads } = relay();
  const draft = attachmentDraft(session, "full", "one", false, [
    "restart",
    "draft:full:files",
  ]);
  const unsubscribe = draft.subscribe(() => {});
  act(() => void draft.add([note()]));
  await waitFor(() => expect(uploads).toHaveLength(1));
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  await act(async () => uploads[0]?.resolve(descriptor));
  full.mockRestore();
  expect(draft.snapshot()[0]?.status).toBe("ready");
  expect(hasUnsavedAttachment(session)).toBe(true);

  act(() => draft.clear());
  expect(hasUnsavedAttachment(session)).toBe(false);
  unsubscribe();
});

it("counts an open scheduled edit's failed upload until the edit closes", async () => {
  const { session, uploads } = relay();
  // A scheduled edit has no saved place. Its uploaded files never count.
  const scheduled = attachmentDraft(session, "scheduled", "one");
  const close = scheduled.subscribe(() => {});
  act(() =>
    scheduled.adopt([
      { id: "kept", file: note(), status: "ready", uploaded: descriptor },
    ]),
  );
  expect(hasUnsavedAttachment(session)).toBe(false);

  // A new file fails to upload while the edit is open.
  act(() => void scheduled.add([note()]));
  await waitFor(() => expect(uploads).toHaveLength(1));
  await act(async () => uploads[0]?.reject(new Error("relay down")));
  expect(scheduled.snapshot().map((item) => item.status)).toEqual([
    "ready",
    "error",
  ]);
  expect(hasUnsavedAttachment(session)).toBe(true);

  // Closing the edit discards its files, so they stop holding the restart.
  act(() => close());
  expect(hasUnsavedAttachment(session)).toBe(false);
});

it("counts a draft with no saved place again when its composer reopens it", async () => {
  const { session, uploads } = relay();
  // Without a host, a channel's draft stays in this tab across navigation.
  const draft = attachmentDraft(session, "no-host", "one");
  const leave = draft.subscribe(() => {});
  act(() => void draft.add([note()]));
  await waitFor(() => expect(uploads).toHaveLength(1));
  await act(async () => uploads[0]?.reject(new Error("relay down")));
  act(() => leave());
  expect(hasUnsavedAttachment(session)).toBe(false);

  const back = draft.subscribe(() => {});
  expect(hasUnsavedAttachment(session)).toBe(true);
  act(() => draft.clear());
  expect(hasUnsavedAttachment(session)).toBe(false);
  back();
});

it("leaves out a closed draft with no saved place and drafts of a replaced session", async () => {
  const { session, uploads } = relay();
  const scheduled = attachmentDraft(session, "scheduled", "one");
  scheduled.adopt([
    { id: "kept", file: note(), status: "ready", uploaded: descriptor },
  ]);
  expect(hasUnsavedAttachment(session)).toBe(false);

  // A file fails to upload, then the relay session is replaced.
  const draft = attachmentDraft(session, "saved", "one", false, [
    "restart",
    "draft:replaced:files",
  ]);
  const unsubscribe = draft.subscribe(() => {});
  act(() => void draft.add([note()]));
  await waitFor(() => expect(uploads).toHaveLength(1));
  await act(async () => uploads[0]?.reject(new Error("relay down")));
  expect(hasUnsavedAttachment(session)).toBe(true);
  const next = relay().session;
  expect(hasUnsavedAttachment(next)).toBe(false);
  expect(hasUnsavedAttachment(undefined)).toBe(false);
  unsubscribe();
  act(() => draft.clear());
});

it("counts a voice capture from its start until it is canceled or its composer closes", () => {
  const store = { snapshot: () => [] } as unknown as AttachmentDraft;
  const Capture = (() => null) as ComponentType<ComposerCaptureProps>;
  const first = renderHook(() => useVoiceCapture(store, false, () => {}));
  expect(voiceCaptureActive()).toBe(false);

  let stop: (() => void) | false = false;
  act(() => {
    stop = first.result.current.begin(Capture);
  });
  expect(voiceCaptureActive()).toBe(true);
  act(() => {
    if (stop) stop();
  });
  expect(voiceCaptureActive()).toBe(false);

  act(() => void first.result.current.begin(Capture));
  expect(voiceCaptureActive()).toBe(true);
  first.unmount();
  expect(voiceCaptureActive()).toBe(false);
});

it("counts a voice capture until it is attached, and keeps counting when attaching fails", () => {
  let refuse = true;
  const store = {
    snapshot: () => [],
    add: () => {
      if (refuse) throw new Error("Too many files");
      return [];
    },
  } as unknown as AttachmentDraft;
  let accept: ComposerCaptureProps["accept"] | undefined;
  const Capture = ((props: ComposerCaptureProps) => {
    accept = props.accept;
    return null;
  }) as ComponentType<ComposerCaptureProps>;
  const report = vi.fn();
  const view = renderHook(() => useVoiceCapture(store, false, report));
  act(() => void view.result.current.begin(Capture));
  // The capture's accept reads the capture the hook rendered with.
  render(view.result.current.element);
  expect(voiceCaptureActive()).toBe(true);
  const recording = { file: note() } as Parameters<
    ComposerCaptureProps["accept"]
  >[0];

  act(() => void accept?.(recording));
  expect(report).toHaveBeenCalledWith("Too many files");
  expect(voiceCaptureActive()).toBe(true);

  refuse = false;
  act(() => void accept?.(recording));
  expect(voiceCaptureActive()).toBe(false);
  view.unmount();
});

it("counts a background send until it publishes, and a kept failed send until its notice goes", async () => {
  const { session } = relay();
  const destination = { name: "#one", link: "buzz://channel/one" };
  const sent = (id: string): DraftAttachment => ({
    id,
    file: note(),
    status: "ready",
    uploaded: descriptor,
  });
  let publish: (() => void) | undefined;
  act(() =>
    sendInBackground(
      session,
      "one",
      "one",
      destination,
      [sent("published")],
      () =>
        new Promise<void>((resolve) => {
          publish = resolve;
        }),
      () => true,
    ),
  );
  expect(backgroundSendAtRisk(session)).toBe(true);
  await waitFor(() => expect(publish).toBeDefined());
  expect(backgroundSendAtRisk(session)).toBe(true);
  await act(async () => publish?.());
  await waitFor(() => expect(backgroundSendAtRisk(session)).toBe(false));

  // The publish fails and the draft cannot take the files back, so only the
  // recovery notice still reaches them.
  const queue = renderHook(() => useBackgroundUploads(session));
  const recover = vi.fn(() => false);
  act(() =>
    sendInBackground(
      session,
      "one",
      "one",
      destination,
      [sent("kept")],
      () => Promise.reject(new Error("relay down")),
      recover,
    ),
  );
  await waitFor(() => expect(queue.result.current.uploading).toBe(false));
  expect(recover).toHaveBeenCalledOnce();
  expect(backgroundSendAtRisk(session)).toBe(true);

  // A failed retry keeps it counted; a retry that restores the files ends it.
  const kept = () => queue.result.current.notices.find((n) => n.retry);
  act(() => kept()?.retry?.());
  expect(backgroundSendAtRisk(session)).toBe(true);
  recover.mockReturnValue(true);
  act(() => kept()?.retry?.());
  expect(backgroundSendAtRisk(session)).toBe(false);
  queue.unmount();
});
