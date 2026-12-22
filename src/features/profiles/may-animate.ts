import { pngChunks, readGif, webpChunks } from "../messages/image-metadata";
import { imageType } from "../relay/attachment-limits";
import { decodeBase64 } from "../../shared/base64";

function animates(bytes: Uint8Array) {
  switch (imageType(bytes)) {
    case "image/gif":
      return readGif(bytes).frames > 1;
    case "image/png":
      return pngChunks(bytes).some(({ kind }) => kind === "acTL");
    case "image/webp":
      return webpChunks(bytes).some(({ kind }) => kind === "ANIM");
    default:
      return false;
  }
}

// The latest inline pictures read, since avatars ask on every render.
const READ_KEPT = 200;
const read = new Map<string, boolean>();

function inlineAnimates(src: string, encoded: string) {
  const known = read.get(src);
  if (known !== undefined) return known;
  let result = true;
  try {
    result = animates(decodeBase64(encoded));
  } catch {
    // A browser may still play a file these can't read.
  }
  read.set(src, result);
  for (const oldest of read.keys()) {
    if (read.size <= READ_KEPT) break;
    read.delete(oldest);
  }
  return result;
}

/** Whether an avatar's picture may move, told without a request. An inline one
 * is read. One hosted elsewhere goes by its file extension, so an animation
 * without one, or named `.png` as most stills are, isn't caught. The relay's
 * own never match: the host rewrites their URLs to its media route before they
 * reach an avatar, and serves small ones as stills. */
export function mayAnimate(src: string) {
  const inline = /^data:image\/(?:gif|png|webp);base64,/i.exec(src);
  if (inline) return inlineAnimates(src, src.slice(inline[0].length));
  return /^https:[^?#]*\.(?:gif|webp|apng)(?:[?#]|$)/i.test(src);
}
