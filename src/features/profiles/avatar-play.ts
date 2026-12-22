/** The fade back to the still: --duration-settle. */
const FADE_MS = 220;

/** One play of an avatar over its still: `playing` from its first frame, then
 * `ending` while it fades back, then undefined once it is gone. */
export type AvatarPlayPhase = "playing" | "ending" | undefined;

/** One request to play an avatar, shared by everything that shows it. It is
 * `over` once it has run its course or can't: it finished, failed, or came
 * while avatars were kept still. It never plays after that. */
export type AvatarPlayRequest = { over: boolean };
export const newAvatarPlay = (): AvatarPlayRequest => ({ over: false });

/** Times one play, for a picture or a video. `start` once its first frame is
 * ready. `cancel` fades back early, or drops a play that never showed; `end`
 * does too, and the request is over. */
export function avatarPlay(
  request: AvatarPlayRequest,
  onPhase: (phase: AvatarPlayPhase) => void,
) {
  let showing = false;
  let ended = false;
  let playing = 0;
  const cancel = () => {
    if (ended) return;
    ended = true;
    window.clearTimeout(playing);
    if (!showing) {
      onPhase(undefined);
      return;
    }
    onPhase("ending");
    window.setTimeout(() => onPhase(undefined), FADE_MS);
  };
  const end = () => {
    if (!ended) request.over = true;
    cancel();
  };
  const start = (playMs: number) => {
    if (ended || showing) return;
    showing = true;
    onPhase("playing");
    playing = window.setTimeout(end, playMs);
  };
  return { start, end, cancel };
}

/** One play shared by several copies of the same avatar, such as a portrait
 * and the backdrop behind it. Copies that join with the same `request` before it
 * starts wait for each other's first frame, then share one timer and fade; if
 * one can't play, none does. `start` says whether the play has started. */
export function avatarPlayTogether() {
  let forming:
    | {
        request: AvatarPlayRequest;
        copies: Set<(phase: AvatarPlayPhase) => void>;
        waiting: Set<(phase: AvatarPlayPhase) => void>;
        play: ReturnType<typeof avatarPlay>;
      }
    | undefined;
  return (
    request: AvatarPlayRequest,
    onPhase: (phase: AvatarPlayPhase) => void,
  ) => {
    if (forming?.request !== request) {
      const copies = new Set<(phase: AvatarPlayPhase) => void>();
      const play = avatarPlay(request, (phase) => {
        // Started or dropped: the next copy to join begins another play.
        if (forming?.copies === copies) forming = undefined;
        for (const copy of copies) copy(phase);
      });
      forming = { request, copies, waiting: new Set(), play };
    }
    const { copies, waiting, play } = forming;
    copies.add(onPhase);
    waiting.add(onPhase);
    return {
      start(playMs: number) {
        waiting.delete(onPhase);
        if (waiting.size) return false;
        play.start(playMs);
        return true;
      },
      end: play.end,
      cancel: play.cancel,
    };
  };
}
