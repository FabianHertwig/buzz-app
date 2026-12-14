import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { receiveAttachment } from "./attachment-file.mjs";
import {
  fitPixels,
  jpegDimensions,
  mediaByteLimit,
} from "../src/features/relay/attachment-limits.ts";
import { join } from "node:path";
import {
  videoDemuxer,
  isHeic,
  isVoiceNote,
  audioUploadDemuxer,
  VIDEO_PREPARATION_MS,
} from "../src/features/relay/video-preparation.ts";
import { UploadError, UPLOAD_MAX_BYTES } from "./attachment-upload.mjs";

// Fit the relay's 3840x2160 envelope in either orientation (Retina screen
// recordings exceed it) at even dimensions, never upscale, then pad the odd
// edges of unscaled input for yuv420p.
const VIDEO_FILTER =
  "scale=w='if(lt(min(3840/max(iw,ih),2160/min(iw,ih)),1),round(iw*min(3840/max(iw,ih),2160/min(iw,ih))/2)*2,iw)':h='if(lt(min(3840/max(iw,ih),2160/min(iw,ih)),1),round(ih*min(3840/max(iw,ih),2160/min(iw,ih))/2)*2,ih)',pad=ceil(iw/2)*2:ceil(ih/2)*2";

// Wait for close even after abort: cleanup must not race a still-writing process.
function run(args, signal, timeout = VIDEO_PREPARATION_MS) {
  return new Promise((resolve, reject) => {
    let failure;
    let stdout;
    const child = execFile(
      "ffmpeg",
      args,
      {
        signal,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 8192,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          LANG: "C",
          ...(process.platform === "win32"
            ? { SystemRoot: process.env.SystemRoot }
            : {}),
        },
      },
      (error, output) => {
        stdout = output;
        failure ??= error;
      },
    );
    child.on("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (failure || code !== 0)
        reject(failure ?? new Error("Conversion failed"));
      else resolve(stdout);
    });
  });
}

/** FFmpeg can carry ICC profiles through -map_metadata -1 as frame side
 * data. Strip them before upload, without re-encoding the image. */
async function prepareJpeg(path, directory, signal) {
  const file = await open(path);
  let header;
  try {
    // Room for an ICC profile segment ahead of the frame header.
    header = new Uint8Array(1 << 20);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    header = header.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
  const parts = [];
  let keep = 0;
  const size = jpegDimensions(header, (start, end) => {
    parts.push(header.subarray(keep, start));
    keep = end;
  });
  if (!size) throw new UploadError("image");
  const fit = fitPixels(size.width, size.height);
  if (fit.width !== size.width || fit.height !== size.height)
    return { path, fit };
  if (!keep) return { path };
  if ((await stat(path)).size > mediaByteLimit("image/jpeg"))
    throw new UploadError("size", 413);
  const clean = join(directory, "clean.jpg");
  await pipeline(
    async function* () {
      yield* parts;
      yield* createReadStream(path, { start: keep });
    },
    createWriteStream(clean),
    { signal },
  );
  return { path: clean };
}

/** Development host only: no signing, relay calls, source paths or shell input. */
export async function prepareMedia(req, callerSignal, deliver) {
  // One host-owned deadline covers input, conversion AND a stalled output reader.
  const signal = AbortSignal.any([
    callerSignal,
    AbortSignal.timeout(VIDEO_PREPARATION_MS),
  ]);
  const spool = await receiveAttachment(
    req,
    UPLOAD_MAX_BYTES,
    signal,
    () => new UploadError("size", 413),
  );
  try {
    signal.throwIfAborted();
    const name = req.headers["x-attachment-name"]
      ? decodeURIComponent(req.headers["x-attachment-name"])
      : "";
    const audio = audioUploadDemuxer(name, spool.header);
    const voice = isVoiceNote(name) || !!audio;
    const heic = !voice && isHeic(spool.header, name);
    const demuxer = voice ? audio : heic ? "mov" : videoDemuxer(spool.header);
    if (!demuxer) throw new UploadError("video");
    const type = heic ? "image/jpeg" : "video/mp4";
    const limit = mediaByteLimit(type);
    const source = spool.path;
    let output = join(spool.directory, heic ? "prepared.jpg" : "prepared.mp4");
    // Fixed demuxers prevent playlist inputs; MOV external data references are disabled.
    const input =
      demuxer === "mov"
        ? ["-enable_drefs", "0", "-use_absolute_path", "0"]
        : [];
    let outputLimitExceeded = false;
    const conversion = new AbortController();
    const bounded = AbortSignal.any([signal, conversion.signal]);
    // Do not use ffmpeg -fs: it can exit successfully with a truncated clip.
    const monitor = setInterval(() => {
      void stat(output)
        .then((value) => {
          if (value.size > limit) {
            outputLimitExceeded = true;
            conversion.abort();
          }
        })
        .catch(() => {}); // Output need not exist yet; process completion is authoritative.
    }, 250);
    try {
      if (heic) {
        const version = await run(["-version"], bounded, 5_000);
        const major = /^ffmpeg version n?(\d+)\./.exec(version ?? "")?.[1];
        if (!major || Number(major) < 8) throw new UploadError("ffmpeg", 503);
      }
      await run(
        [
          "-y",
          "-nostdin",
          "-loglevel",
          "error",
          ...(voice ? ["-f", "lavfi", "-i", "color=c=black:s=16x16:r=1"] : []),
          "-protocol_whitelist",
          "file,pipe",
          "-f",
          demuxer,
          ...input,
          "-i",
          source,
          ...(heic
            ? [
                // Automatic selection assembles HEIC grids, not the first tile.
                "-map_metadata",
                "-1",
                "-frames:v",
                "1",
                "-fflags",
                "+bitexact",
                "-flags:v",
                "+bitexact",
                "-q:v",
                "2",
              ]
            : [
                "-map",
                "0:v:0",
                "-map",
                voice ? "1:a:0" : "0:a:0?",
                ...(voice ? ["-shortest"] : []),
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-sn",
                "-dn",
                "-fflags",
                "+bitexact",
                "-flags:v",
                "+bitexact",
                "-flags:a",
                "+bitexact",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "23",
                "-pix_fmt",
                "yuv420p",
                "-vf",
                VIDEO_FILTER,
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                "-metadata",
                "encoder=",
              ]),
          output,
        ],
        bounded,
        heic ? 60_000 : VIDEO_PREPARATION_MS,
      );
      // ffmpeg's automatic HEIC grid assembly can't take a -vf filter, so an
      // image over the relay's pixel limit is scaled in a second pass.
      const jpeg = heic
        ? await prepareJpeg(output, spool.directory, bounded)
        : undefined;
      output = jpeg?.path ?? output;
      const fit = jpeg?.fit;
      if (fit) {
        const source = output;
        output = join(spool.directory, "scaled.jpg"); // The monitor follows it.
        await run(
          [
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-f",
            "jpeg_pipe",
            "-i",
            source,
            "-map_metadata",
            "-1",
            "-frames:v",
            "1",
            "-vf",
            `scale=${fit.width}:${fit.height}:flags=lanczos,sidedata=mode=delete:type=ICC_PROFILE`,
            "-fflags",
            "+bitexact",
            "-flags:v",
            "+bitexact",
            "-q:v",
            "2",
            output,
          ],
          bounded,
          60_000,
        );
      }
    } catch (error) {
      signal.throwIfAborted();
      if (outputLimitExceeded) throw new UploadError("size", 413);
      if (error instanceof UploadError) throw error;
      throw new UploadError(
        error.code === "ENOENT" ? "ffmpeg" : heic ? "image" : "video",
        error.code === "ENOENT" ? 503 : 400,
      );
    } finally {
      clearInterval(monitor);
    }
    signal.throwIfAborted();
    if (outputLimitExceeded) throw new UploadError("size", 413);
    const prepared = await stat(output);
    if (!prepared.size || prepared.size > limit)
      throw new UploadError("size", 413);
    // The route awaits transfer completion before this request releases its temp files.
    return await deliver(output, type, prepared.size, signal);
  } finally {
    await spool.cleanup();
  }
}
