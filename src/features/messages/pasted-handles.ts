/** Standalone single-word handles, before checking their surrounding markup. */
export function pastedHandles(text: string) {
  return [
    ...text.matchAll(
      /(?:^|[\s([{])@([\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*)/gu,
    ),
  ].flatMap((match) => {
    const name = match[1];
    if (!name) return [];
    const end = match.index + match[0].length;
    return /[\p{L}\p{M}\p{N}_@/[-]/u.test(text[end] ?? "")
      ? []
      : [{ start: end - name.length - 1, end, name }];
  });
}
