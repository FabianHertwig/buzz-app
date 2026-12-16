import { safeMessageUrl } from "../relay/message-content";

// Accept a single file in Vite's build output or the development gallery.
const bundledAsset =
  /^(?:(?:\.?\/)?assets|\/src\/bundled\/screenshots)\/[\w-][\w.-]*\.(?:webp|png|jpe?g|gif|mp4|webm)$/i;

export function bundledMediaUrl(value?: string) {
  return value && bundledAsset.test(value) ? value : undefined;
}

export function listingImageUrl(value?: string) {
  if (!value) return;
  if (bundledMediaUrl(value)) return value;
  const url = safeMessageUrl(value);
  if (!url) return;
  const host = new URL(url).hostname.replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.startsWith("127.") ||
    host === "0.0.0.0" ||
    host === "[::]" ||
    host === "[::1]" ||
    // URL serializes IPv4-mapped addresses as hexadecimal IPv6.
    host === "[::ffff:0:0]" ||
    /^\[::ffff:7f[\da-f]{2}:/.test(host)
  )
    return;
  return url;
}
