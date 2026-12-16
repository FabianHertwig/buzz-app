import { useEffect, useState } from "react";

/** Composers showing edits that exist only in their editor: an open edit of
 * a sent or scheduled message, a draft (or a New message or New chat
 * prompt) whose save to this device failed, or one whose saved draft changed
 * elsewhere. An app restart would lose them.
 * Closing the composer discards them, so it drops out. */
const composers = new Set<object>();

/** Typed text that waits for its debounced save. Each flush saves it now and
 * reports whether it is still only in the editor. */
const pendingSaves = new Set<() => boolean>();

export function unsavedEditsHeld() {
  // Flush every pending save, so a failure shows before a restart can run.
  const failed = [...pendingSaves].filter((flush) => flush()).length > 0;
  return failed || composers.size > 0;
}

/** Holds the restart for edits kept outside a composer, until released. */
export function holdUnsavedEdits() {
  const token = {};
  composers.add(token);
  return () => {
    composers.delete(token);
  };
}

export function registerPendingSave(flush: () => boolean) {
  pendingSaves.add(flush);
  return () => {
    pendingSaves.delete(flush);
  };
}

export function useUnsavedEdits(held: boolean) {
  const [token] = useState(() => ({}));
  useEffect(() => {
    if (!held) return;
    composers.add(token);
    return () => {
      composers.delete(token);
    };
  }, [held, token]);
}
