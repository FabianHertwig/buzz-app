/** Standalone single-word handles, before checking their surrounding markup. */
export function pastedHandles(text: string) {
  return [
    ...text.matchAll(
      /(?:^|[\s([{])@(\.?)([\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*)/gu,
    ),
  ].flatMap((match) => {
    const name = match[2];
    if (!name) return [];
    // `@.Name` names them without notifying them.
    const quiet = match[1] === ".";
    const end = match.index + match[0].length;
    return /[\p{L}\p{M}\p{N}_@/[-]/u.test(text[end] ?? "")
      ? []
      : [
          {
            start: end - name.length - 1 - Number(quiet),
            end,
            name,
            ...(quiet ? { quiet: true as const } : {}),
          },
        ];
  });
}
