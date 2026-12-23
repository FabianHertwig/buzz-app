/** Solo, alone with agents: who a draft addresses. A draft that opens with a
 * tag is for the agents it tags; a tag further in joins the toolbar's agents.
 * `named` tells a notifying tag from a reference, which never opens one. A
 * team chip tags each member at one place, so it opens the draft when any
 * member is named. */
export function soloAudience<T extends Readonly<{ pubkey: string }>>(
  text: string,
  typed: readonly (T & Readonly<{ start: number }>)[],
  toolbar: readonly T[],
  named: (pubkey: string) => boolean,
): { opensWithTag: boolean; recipients: readonly T[] } {
  const start = Math.min(...typed.map((item) => item.start));
  const opensWithTag =
    typed.some((item) => item.start === start && named(item.pubkey)) &&
    !text.slice(0, start).trim();
  const recipients = opensWithTag ? typed : [...toolbar, ...typed];
  return {
    opensWithTag,
    recipients: [
      ...new Map(recipients.map((item) => [item.pubkey, item])).values(),
    ],
  };
}
