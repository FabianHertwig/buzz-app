import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { animateAvatarsPreference } from "../profiles/animate-avatars-preference";
import { avatarPlayMs } from "../profiles/avatar-animation";
import {
  avatarPlayTogether,
  type AvatarPlayPhase,
  type AvatarPlayRequest,
} from "../profiles/avatar-play";
import { avatarAnimation, type agentAvatars } from "./avatar-packs";
import styles from "./PackedAgentAvatar.module.css";

// Follow the system setting while mounted, not only at first render.
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(change: () => void) {
  const media = window.matchMedia?.(reducedMotionQuery);
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
}
const prefersReducedMotion = () =>
  !!window.matchMedia?.(reducedMotionQuery).matches;

/** The system's reduced-motion setting, followed live while mounted. */
export function usePrefersReducedMotion() {
  // Markup rendered without a window (static export) stays still.
  return useSyncExternalStore(
    subscribeReducedMotion,
    prefersReducedMotion,
    () => true,
  );
}

/** Whether every avatar stays still: under Reduce Motion, or with Animate
 * avatars off. Followed live while mounted. */
export function useAvatarsStill() {
  const reduced = usePrefersReducedMotion();
  const animate = animateAvatarsPreference.usePreference();
  return reduced || !animate;
}

// Covered panes stay laid out under `visibility: hidden`, which an
// IntersectionObserver still reports as intersecting. One observer rechecks
// mounted avatars whenever a pane is covered or revealed.
const coverChecks = new Set<() => void>();
let coverObserver: MutationObserver | undefined;
function watchCovering(check: () => void) {
  coverChecks.add(check);
  if (!coverObserver) {
    coverObserver = new MutationObserver(() => {
      for (const recheck of coverChecks) recheck();
    });
    coverObserver.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-covered"],
    });
  }
  return () => {
    coverChecks.delete(check);
    if (coverChecks.size) return;
    coverObserver?.disconnect();
    coverObserver = undefined;
  };
}

/** Whether an element has been on screen outside any covered pane, so an
 * animation below the fold or under another pane isn't fetched yet. It stays
 * true once seen. Without IntersectionObserver it counts as seen. */
export function useSeenOnScreen<T extends Element>() {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useLayoutEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    let intersecting = false;
    const update = () => {
      if (intersecting && !element.closest("[data-covered]")) setSeen(true);
    };
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = !!entry?.isIntersecting;
      update();
    });
    observer.observe(element);
    const unwatch = watchCovering(update);
    return () => {
      observer.disconnect();
      unwatch();
    };
  }, [seen]);
  return [ref, seen] as const;
}

type PackAvatar = (typeof agentAvatars)[number];
type Run = Readonly<{
  id: number;
  avatar: string;
  phase: AvatarPlayPhase | "loading";
  start: (playMs: number) => boolean;
  end: () => void;
}>;
let lastRun = 0;

const Together = createContext<
  ReturnType<typeof avatarPlayTogether> | undefined
>(undefined);

/** Copies of one built-in avatar inside, such as a portrait and its backdrop,
 * share each play: they start and fade together, or all stay still. */
export function PackedAvatarsTogether({ children }: { children: ReactNode }) {
  const [together] = useState(avatarPlayTogether);
  return <Together value={together}>{children}</Together>;
}

/** A built-in avatar: its still, and its animation once per `play`, timed and
 * faded as an uploaded one's is (see `useAvatarAnimation`). Nothing downloads
 * until `play` is set, nor while avatars stay still. The still shows until the
 * video's first frame, and stays if it can't play. */
export function PackedAgentAvatar({
  avatar,
  fit = "contain",
  play,
}: {
  avatar: PackAvatar;
  fit?: "contain" | "cover";
  play?: AvatarPlayRequest | undefined;
}) {
  const still = useAvatarsStill();
  const shared = useContext(Together);
  const [alone] = useState(avatarPlayTogether);
  const join = shared ?? alone;
  // A play that is fading back can overlap the next one loading.
  const [runs, setRuns] = useState<readonly Run[]>([]);
  useEffect(() => {
    if (still) {
      // Dropped, not faded, and over, so turning avatars back on can't bring
      // one back.
      setRuns([]);
      if (play) play.over = true;
      return;
    }
    if (!play || play.over) return;
    const id = ++lastRun;
    const { start, end, cancel } = join(play, (phase) =>
      setRuns((current) =>
        phase
          ? current.map((run) => (run.id === id ? { ...run, phase } : run))
          : current.filter((run) => run.id !== id),
      ),
    );
    setRuns((current) => [
      ...current,
      { id, avatar: avatar.id, phase: "loading", start, end },
    ]);
    return cancel;
  }, [avatar.id, join, still, play]);
  // Turning avatars still, or changing the picture, returns to the still at once.
  const shown = still ? [] : runs.filter((run) => run.avatar === avatar.id);
  const phase = (["playing", "ending"] as const).find((phase) =>
    shown.some((run) => run.phase === phase),
  );
  return (
    <div className={styles.avatar} data-fit={fit}>
      <img
        className={styles.still}
        data-loaded="true"
        data-under-play={phase}
        src={avatar.preview}
        alt={avatar.label}
      />
      {shown.map((run) => (
        <PackPlay key={run.id} run={run} />
      ))}
    </div>
  );
}

function PackPlay({ run }: { run: Run }) {
  const { start, end, phase } = run;
  const video = useRef<HTMLVideoElement>(null);
  // On its first frame, waiting for the copies that play with it.
  const held = useRef(false);
  useLayoutEffect(() => {
    const element = video.current;
    if (!element) return;
    // React sets `muted` as a property only; autoplay also needs the default.
    element.muted = true;
    element.defaultMuted = true;
    let live = true;
    const first = () => {
      if (!live || start(avatarPlayMs(element.duration * 1000))) return;
      held.current = true;
      element.pause();
    };
    // `playing` can come before the first frame is painted.
    if (typeof element.requestVideoFrameCallback === "function")
      element.requestVideoFrameCallback(first);
    else element.addEventListener("playing", first, { once: true });
    // Blocked autoplay keeps the still; the next play tries again.
    void element.play()?.catch((error: unknown) => {
      // Holding the first frame aborts the request that led to it.
      if (live && (error as Error | undefined)?.name !== "AbortError") end();
    });
    return () => {
      live = false;
      element.removeEventListener("playing", first);
      element.pause();
    };
  }, [start, end]);
  useLayoutEffect(() => {
    if (phase !== "playing" || !held.current) return;
    held.current = false;
    void video.current?.play()?.catch(end);
  }, [phase, end]);
  const media = avatarAnimation(run.avatar);
  // Prefer Apple's alpha HEVC only on Apple WebKit. Linux WebKit can
  // advertise HEVC decoding without Apple's alpha-video support.
  const appleWebkit =
    /^(Mac|iPhone|iPad|iPod)/.test(navigator.platform) &&
    /AppleWebKit/.test(navigator.userAgent) &&
    !/Chrome|Chromium|Edg/.test(navigator.userAgent);
  const hevc = { src: media.hevc, type: 'video/mp4; codecs="hvc1"' };
  const webm = { src: media.webm, type: "video/webm" };
  const sources = (appleWebkit ? [hevc, webm] : [webm, hevc]).filter(
    (source) => source.src,
  );
  return (
    // biome-ignore lint/a11y/noAriaHiddenOnFocusable: without controls it takes no focus; the still names the avatar.
    <video
      ref={video}
      className={styles.play}
      data-phase={phase}
      aria-hidden="true"
      controls={false}
      disablePictureInPicture
      muted
      loop
      playsInline
      preload="auto"
      onError={end}
    >
      {sources.map((source, index) => (
        <source
          key={source.type}
          {...source}
          onError={index === sources.length - 1 ? end : undefined}
        />
      ))}
    </video>
  );
}
