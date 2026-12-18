import { invoke } from "@tauri-apps/api/core";
import type { PrivateArtifactContent } from "../artifact-storage/types";
import { eventDto } from "./events";

type Scope = Readonly<{
  viewer: string;
  community: string;
  plugin: string;
  collection: string;
  type: string;
}>;

const invalid = () => new Error("Private artifact content unavailable");
const maxContent = 48 * 1024;
// NIP-44 v2: 65536 padded bytes plus version, nonce, length and MAC, in base64.
const maxCiphertext = 4 * Math.ceil((65536 + 67) / 3);

/** The collection supplies the scope. Native validates the signed envelope and
 * performs the only key operation. No network or persistent plaintext cache. */
export function privateArtifactContent(
  scope: Scope,
  partition: string,
  lifetime: AbortSignal,
  valid: () => void,
): PrivateArtifactContent {
  async function run(
    signal: AbortSignal,
    prepare: () => { action: "seal" | "read" },
  ): Promise<string> {
    const active = AbortSignal.any([signal, lifetime]);
    const ensureCurrent = () => {
      valid();
      active.throwIfAborted();
    };
    let stop: (() => void) | undefined;
    try {
      ensureCurrent();
      const operation = prepare();
      ensureCurrent();
      // An IPC already dispatched may finish after disposal. Reject immediately
      // and never deliver that result, even if the same account signs back in.
      const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(invalid());
        active.addEventListener("abort", stop, { once: true });
      });
      const result = await Promise.race([
        invoke<unknown>("relay_private_artifact_content", { scope, operation }),
        cancelled,
      ]);
      ensureCurrent();
      if (typeof result !== "string") throw invalid();
      return result;
    } catch {
      if (active.aborted)
        throw new DOMException(
          "Private artifact operation cancelled",
          "AbortError",
        );
      throw invalid();
    } finally {
      if (stop) active.removeEventListener("abort", stop);
    }
  }

  return {
    seal(input, signal) {
      return run(signal, () => {
        const {
          partition: requested,
          channelId,
          id,
          type,
          prev,
          content,
        } = input;
        if (
          requested !== partition ||
          type !== scope.type ||
          typeof channelId !== "string" ||
          channelId.length !== 36 ||
          typeof id !== "string" ||
          id.length !== 36 ||
          (prev !== null && (typeof prev !== "string" || prev.length !== 64)) ||
          typeof content !== "string" ||
          content.length > maxContent ||
          new TextEncoder().encode(content).length > maxContent
        )
          throw invalid();
        return { action: "seal", channelId, id, prev, content };
      });
    },
    read(input, signal) {
      return run(signal, () => {
        const { partition: requested, event } = input;
        if (
          requested !== partition ||
          event.kind !== 45010 ||
          event.pubkey !== scope.viewer ||
          event.content.length > maxCiphertext ||
          event.tags.length > 7 ||
          event.tags.some(
            (tag) =>
              tag.length !== 2 || tag.some((value) => value.length > 128),
          )
        )
          throw invalid();
        return { action: "read", event: eventDto(event) };
      });
    },
  };
}
