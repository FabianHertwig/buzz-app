import { expect, it } from "vitest";
import { angleLink, linkAt } from "./link-forms";

const url = "https://example.test/a";

it("rewrites only the chosen occurrence of a repeated URL", () => {
  const source = `${url} then ${url} then ${url}`;
  expect(angleLink(source, { url, written: "bare", occurrence: 1 })).toBe(
    `${url} then <${url}> then ${url}`,
  );
  expect(
    angleLink(`**bold** ${url}, _more_`, {
      url,
      written: "bare",
      occurrence: 0,
    }),
  ).toBe(`**bold** <${url}>, _more_`);
});

it("counts occurrences past links written other ways", () => {
  const source = `<${url}> [${url}](${url}) ${url}`;
  expect(angleLink(source, { url, written: "labeled", occurrence: 1 })).toBe(
    `<${url}> <${url}> ${url}`,
  );
  expect(angleLink(source, { url, written: "bare", occurrence: 2 })).toBe(
    `<${url}> [${url}](${url}) <${url}>`,
  );
});

it("leaves code spans and blocks alone", () => {
  const source = `\`${url}\`\n\n\`\`\`\n${url}\n\`\`\`\n\n    ${url}\n\n${url}`;
  expect(angleLink(source, { url, written: "bare", occurrence: 0 })).toBe(
    `\`${url}\`\n\n\`\`\`\n${url}\n\`\`\`\n\n    ${url}\n\n<${url}>`,
  );
  expect(
    angleLink(source, { url, written: "bare", occurrence: 1 }),
  ).toBeUndefined();
});

it("keeps a labeled link's label", () => {
  expect(
    angleLink(`See [the **docs**](${url}) and [](${url}).`, {
      url,
      written: "labeled",
      occurrence: 0,
    }),
  ).toBe(`See [the **docs**](<${url}>) and [](${url}).`);
  expect(
    angleLink(`[](${url})`, { url, written: "labeled", occurrence: 0 }),
  ).toBe(`[](<${url}>)`);
  expect(
    angleLink(`[docs](\n  ${url} )`, {
      url,
      written: "labeled",
      occurrence: 0,
    }),
  ).toBe(`[docs](\n  <${url}> )`);
});

it("writes a scheme-less address with its scheme", () => {
  expect(
    angleLink("see www.example.test.", {
      url: "http://www.example.test",
      written: "bare",
      occurrence: 0,
    }),
  ).toBe("see <http://www.example.test>.");
});

it.each([
  ["a link already in angle brackets", `<${url}>`, "angle"],
  ["a labeled link already in angle brackets", `[docs](<${url}>)`, "labeled"],
  ["a labeled link with a title", `[docs](${url} "Docs")`, "labeled"],
  ["a different written form than the one asked", `[${url}](${url})`, "bare"],
  ["a link that is not there", "no link", "bare"],
] as const)("declines %s", (_name, source, written) => {
  expect(angleLink(source, { url, written, occurrence: 0 })).toBeUndefined();
});

it("declines a destination that cannot sit in angle brackets", () => {
  const spaced = "https://example.test/a%20b";
  expect(
    angleLink(`[${spaced}](<https://example.test/a b>)`, {
      url: spaced,
      written: "labeled",
      occurrence: 0,
    }),
  ).toBeUndefined();
});

it("names a link by the address as written, not as the host opens it", () => {
  const source = "https://example.test https://example.test/";
  expect(
    angleLink(source, {
      url: "https://example.test",
      written: "bare",
      occurrence: 0,
    }),
  ).toBe("<https://example.test> https://example.test/");
  expect(
    angleLink(source, {
      url: "https://example.test/",
      written: "bare",
      occurrence: 0,
    }),
  ).toBe("https://example.test <https://example.test/>");
});

it("finds the link that begins at a position", () => {
  const source = `See ${url} and ${url}`;
  const opens = (value: string) => value === url;
  expect(linkAt(source, 4, opens)).toEqual({
    url,
    written: "bare",
    occurrence: 0,
  });
  expect(linkAt(source, source.lastIndexOf(url), opens)).toEqual({
    url,
    written: "bare",
    occurrence: 1,
  });
  expect(linkAt(source, 5, opens)).toBeUndefined();
  expect(linkAt(source, 4, () => false)).toBeUndefined();
});
