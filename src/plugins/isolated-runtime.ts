// FOUNDATION: Optional service. Only a successful native isolation probe
// registers it. Installing a plugin still requires trusting its author.
declare module "@deepseek-ai/cordis" {
  interface Context {
    isolatedRuntime?: IsolatedRuntime;
  }
}

export type IsolatedRuntime = Readonly<{
  protocol: "genui.layout.v1";
  /** Synchronously snapshot UTF-8 JS for a fresh, caller-owned session.
   * Throws if unavailable. No host authority crosses the byte boundary.
   * The caller must authorize the input and validate the untrusted result. */
  open(options: {
    protocol: "genui.layout.v1";
    bundle: Uint8Array;
    /** Terminal failure or revocation, once. Explicit disposal is silent. */
    onLoss(): void;
  }): IsolatedSession;
}>;

export type IsolatedSession = Readonly<{
  /** One request at a time, each in a new process. UTF-8 JSON in and out.
   * Each byte sequence is limited to 256 KiB. Timeout or error ends the session. */
  render(bytes: Uint8Array): Promise<Uint8Array>;
  /** Immediately revoke pending delivery and request cancellation. Idempotent. */
  dispose(): void;
}>;
