import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mayAnimate } from "./may-animate";

const gif = (frames: number) =>
  Buffer.concat([
    Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00", "latin1"),
    ...Array.from({ length: frames }, () =>
      Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 1, 0]),
    ),
    Buffer.from([0x3b]),
  ]);
const still = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y79d4sAAAAASUVORK5CYII=",
  "base64",
);
// The still with an animation control after its 25-byte header chunk.
const apng = Buffer.concat([
  still.subarray(0, 33),
  Buffer.from("\0\0\0\x08acTL\0\0\0\x02\0\0\0\0\0\0\0\0", "latin1"),
  still.subarray(33),
]);
const webp = readFileSync(
  new URL(
    "../../../tests/fixtures/attachment-media/animated.webp",
    import.meta.url,
  ),
);

it.each([
  ["a GIF of two frames", "gif", gif(2), true],
  ["a GIF of one", "gif", gif(1), false],
  ["a PNG", "png", still, false],
  ["an animated PNG", "png", apng, true],
  ["an animated WebP", "webp", webp, true],
  ["a GIF it can't read", "gif", gif(2).subarray(0, 40), true],
])("reads an inline picture: %s", (_, type, bytes, moves) => {
  const src = `data:image/${type};base64,${bytes.toString("base64")}`;
  expect(mayAnimate(src)).toBe(moves);
  expect(mayAnimate(src)).toBe(moves);
});

it.each([
  ["https://elsewhere.example/ada.GIF?size=64", true],
  ["https://elsewhere.example/ada.webp#top", true],
  ["https://elsewhere.example/ada.apng", true],
  ["https://elsewhere.example/ada.jpg", false],
  ["https://elsewhere.example/ada", false],
  ["https://elsewhere.example/ada?as=.gif", false],
  // GitHub's avatars, and most stills.
  ["https://github.com/ada.png?size=64", false],
  ["buzz-media://localhost/ada.gif", false],
  ["/api/relay/r/media?url=https%3A%2F%2Frelay.example%2Fada.gif", false],
])("goes by a hosted picture's extension: %s", (src, moves) => {
  expect(mayAnimate(src)).toBe(moves);
});
