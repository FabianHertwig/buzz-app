import { Service, type Context } from "@deepseek-ai/cordis";

export interface Seen {
  /** True if recorded, false if absent, undefined if the answer is unknown. */
  has(key: string): boolean | undefined;
  /** Record a key for the current identity. */
  mark(key: string): void;
  subscribe(listener: () => void): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    seen?: Seen;
  }
}

type Viewer = {
  snapshot(): { viewer?: string };
  subscribe(listener: () => void): () => void;
};

/** Adds marks to the device's account partition and returns its saved marks. */
export type SharedSeenStore = (
  viewer: string,
  marks: string[],
) => Promise<string[]>;

type SharedAccount = {
  viewer: string;
  /** Undefined until the first read, null when only web storage is available. */
  marks?: Set<string> | null;
  refreshing: boolean;
  dirty: boolean;
};

function validKey(key: unknown): key is string {
  if (
    typeof key !== "string" ||
    [...key].length > 96 ||
    /[\uD800-\uDFFF]/u.test(key)
  )
    return false;
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1;
}

export class SeenService extends Service implements Seen {
  private prefix: string | undefined;
  private account: SharedAccount | undefined;
  private readonly unsaved = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(
    ctx: Context,
    viewer: Viewer,
    private readonly shared?: SharedSeenStore,
  ) {
    super(ctx, "seen");
    ctx.effect(() => {
      const identityChanged = () => {
        const { viewer: pubkey } = viewer.snapshot();
        const prefix = pubkey ? `buzz.seen.v1:${pubkey}:` : undefined;
        if (this.prefix === prefix) return;
        this.prefix = prefix;
        this.account =
          this.shared && pubkey
            ? { viewer: pubkey, refreshing: false, dirty: false }
            : undefined;
        this.unsaved.clear();
        this.refreshShared();
        this.emit();
      };
      const storageChanged = (event: StorageEvent) => {
        if (
          !this.prefix ||
          (event.key !== null && !event.key.startsWith(this.prefix))
        )
          return;
        try {
          if (event.storageArea !== localStorage) return;
        } catch {
          return;
        }
        if (event.key === null) this.unsaved.clear();
        this.refreshShared();
        this.emit();
      };
      const stop = viewer.subscribe(identityChanged);
      globalThis.window?.addEventListener("storage", storageChanged);
      if (this.shared)
        globalThis.window?.addEventListener("focus", this.refreshShared);
      identityChanged();
      return () => {
        stop();
        globalThis.window?.removeEventListener("storage", storageChanged);
        globalThis.window?.removeEventListener("focus", this.refreshShared);
        this.prefix = undefined;
        this.account = undefined;
        this.unsaved.clear();
        this.listeners.clear();
      };
    });
  }

  has = (key: string): boolean | undefined => {
    if (!this.prefix || !validKey(key)) return undefined;
    if (this.unsaved.has(key) || this.account?.marks?.has(key)) return true;
    try {
      const stored = localStorage.getItem(this.prefix + key);
      if (stored === "1") return true;
      if (stored !== null) return undefined;
    } catch {
      return this.account?.marks ? false : undefined;
    }
    return this.account && this.account.marks === undefined ? undefined : false;
  };

  mark = (key: string): void => {
    if (!this.prefix || !validKey(key)) return;
    const known = this.has(key) === true;
    if (known && !this.unsaved.has(key)) return;
    try {
      // One write per key keeps this set add-only across windows.
      localStorage.setItem(this.prefix + key, "1");
      this.unsaved.delete(key);
    } catch {
      this.unsaved.add(key);
    }
    this.refreshShared();
    if (!known) this.emit();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private refreshShared = () => {
    const { account, prefix, shared } = this;
    if (!account || !prefix || !shared) return;
    account.dirty = true;
    if (account.refreshing) return;
    account.refreshing = true;
    void this.saveShared(account, prefix, shared);
  };

  private async saveShared(
    account: SharedAccount,
    prefix: string,
    shared: SharedSeenStore,
  ) {
    while (account.dirty && this.account === account) {
      account.dirty = false;
      const marks = new Set(this.unsaved);
      try {
        // Import the marks old builds wrote to this origin, leaving those
        // copies available to an older build running alongside this one.
        for (let index = 0; index < localStorage.length; index++) {
          const name = localStorage.key(index);
          if (!name?.startsWith(prefix) || localStorage.getItem(name) !== "1")
            continue;
          const key = name.slice(prefix.length);
          if (validKey(key)) marks.add(key);
        }
      } catch {
        // The native store can still remember marks when web storage is denied.
      }
      let saved: string[];
      try {
        saved = await shared(
          account.viewer,
          [...marks].filter((key) => !account.marks?.has(key)),
        );
      } catch {
        // Fall back to web storage if the first read fails. A later focus or
        // mark can retry and bring in the shared history.
        if (this.account === account && account.marks === undefined) {
          account.marks = null;
          this.emit();
        }
        continue;
      }
      if (this.account !== account) break;
      const changed =
        !account.marks || saved.some((key) => !account.marks?.has(key));
      account.marks = new Set(saved);
      if (changed) this.emit();
    }
    account.refreshing = false;
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}
