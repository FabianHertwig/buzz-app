import {
  animatedAvatar,
  avatarMedia,
  savedAnimation,
} from "../../shared/avatar-source";
import {
  onImageRecovery,
  RETRY_DELAYS_MS,
} from "../../shared/design-system/useReadyImage";
import { useAvatarsStill } from "../agents/PackedAgentAvatar";
import { useEffect, useRef, useState } from "react";
import { communityDestination } from "../communities/destination";
import { registerBrokerCommunity } from "../relay/transport";
import { avatarPreview } from "./avatar-upload";
import {
  avatarAnimationPlayback,
  type AvatarAnimationPlayback,
} from "./avatar-animation";
import { avatarPlay, type AvatarPlayRequest } from "./avatar-play";

/** A protected image must not mount before its destination is registered. */
export function useAvatarPreview(
  value: string,
  community?: string,
  size?: "small",
  /** An already-bound session's thumbnail resolver needs no second registration. */
  thumbnailMedia?: (url: string, size: "small") => string | undefined,
) {
  const source = thumbnailMedia
    ? avatarMedia(value, thumbnailMedia)
    : avatarPreview(value, community, size);
  const destination =
    !thumbnailMedia && source?.startsWith("/api/relay/") && community
      ? communityDestination(community).id
      : undefined;
  const [registered, setRegistered] = useState<string>();
  useEffect(() => {
    if (!destination) return;
    const request = new AbortController();
    setRegistered(undefined);
    void registerBrokerCommunity(destination, request.signal).then(
      () => {
        if (!request.signal.aborted) setRegistered(destination);
      },
      () => {
        // Keep the existing initials fallback; never expose an unregistered URL.
      },
    );
    return () => request.abort();
  }, [destination]);
  return !destination || registered === destination ? source : undefined;
}

// Mounts whose animation check is still waiting, by type and source as the
// check is, so one mount's success hands the rest its bytes.
const waiting = new Map<
  string,
  Set<(playback: AvatarAnimationPlayback) => void>
>();

/** One play of an animated avatar, on its own copy so it starts at frame one
 * even while the same file plays elsewhere. `ending` is the fade back to the
 * still, which shows underneath throughout. */
export type AvatarAnimationPlay = Readonly<{ src: string; ending: boolean }>;

/** Plays an animated avatar's full-size animation once per `play`: whole
 * loops for about 2.5 s, at most 5 s, then a fade back to the still. Nothing
 * is fetched until `play` is set, and clearing it before the file arrives
 * cancels the fetch; each new value plays it again from frame one, and
 * clearing it fades back at once. The animation must first pass
 * the playback check; a failed check retries on the same schedule as a
 * mounted image, and when a connection recovers. Once the retries run out the
 * play is over, so the next one starts the download again. Under reduced motion, or
 * with Animate avatars off, nothing is fetched or played, and turning it off
 * mid-play returns to the still at once. Pass `media` where a session has
 * already bound the community's media access, `community` elsewhere. */
export function useAvatarAnimation(
  picture: string | undefined,
  community: string | undefined,
  media: ((url: string) => string | undefined) | undefined,
  play: AvatarPlayRequest | undefined,
): AvatarAnimationPlay | undefined {
  const still = useAvatarsStill();
  // Reduced motion, or animation turned off, never fetches the animation.
  const parts = still ? undefined : animatedAvatar(picture);
  const saved = still || parts ? undefined : savedAnimation(picture);
  const animation = parts?.animation ?? saved?.animation;
  // Full size: the relay's thumbnail is only the first frame.
  const brokered = useAvatarPreview(media ? "" : (animation ?? ""), community);
  const preview = media ? animation && media(animation) : brokered;
  // Every animation is read before it plays, which only the community's media
  // access allows; one hosted elsewhere stays still.
  const resolved = preview === animation ? undefined : preview;
  // A saved picture must also be the kind its name says.
  const type = saved?.type;
  const [loaded, setLoaded] = useState<{
    source: string;
    playback: AvatarAnimationPlayback;
  }>();
  // A play asked for while avatars stay still is over, not put off.
  useEffect(() => {
    if (!still) return;
    if (play) play.over = true;
    setLoaded(undefined);
  }, [still, play]);
  // The play a download is for, so running out of retries can end it, and the
  // one after that starts a new download.
  const wanted = useRef(play);
  wanted.current = play;
  const [, setGaveUp] = useState<AvatarPlayRequest>();
  // Nothing downloads before a play is asked for, and a play cleared before
  // its file arrives cancels the download and its retries. A loaded file is
  // kept for the next play.
  const source =
    resolved && ((play && !play.over) || loaded?.source === resolved)
      ? resolved
      : undefined;
  useEffect(() => {
    if (!source) return;
    let live = true;
    const request = new AbortController();
    let failures = 0;
    let timer = 0;
    // One request at a time; a recovery during it earns an immediate retry
    // if it fails, as a mounted image's does.
    let pending = false;
    let recovered = false;
    const key = `${type ?? ""} ${source}`;
    const peers =
      waiting.get(key) ??
      new Set<(playback: AvatarAnimationPlayback) => void>();
    waiting.set(key, peers);
    const load = () => {
      if (!live) return;
      if (pending) {
        recovered = true;
        return;
      }
      window.clearTimeout(timer);
      pending = true;
      recovered = false;
      avatarAnimationPlayback(source, type, request.signal).then(
        (playback) => {
          pending = false;
          if (!live) return;
          stop();
          // An animation over the budget never plays, so it isn't retried.
          if (!playback) return;
          setLoaded({ source, playback });
          // Other mounts still waiting on it can play it now.
          for (const peer of [...peers]) peer(playback);
        },
        () => {
          // The still stays meanwhile.
          pending = false;
          if (!live) return;
          const delay = recovered ? 0 : RETRY_DELAYS_MS[failures++];
          if (delay !== undefined) timer = window.setTimeout(load, delay);
          else if (wanted.current) {
            wanted.current.over = true;
            setGaveUp(wanted.current);
          }
        },
      );
    };
    const take = (playback: AvatarAnimationPlayback) => {
      if (!live) return;
      window.clearTimeout(timer);
      stop();
      setLoaded({ source, playback });
    };
    const unsubscribe = onImageRecovery(load);
    peers.add(take);
    const stop = () => {
      unsubscribe();
      peers.delete(take);
      if (!peers.size && waiting.get(key) === peers) waiting.delete(key);
    };
    load();
    return () => {
      live = false;
      request.abort();
      window.clearTimeout(timer);
      stop();
    };
  }, [source, type]);
  const playback = loaded?.source === source ? loaded?.playback : undefined;
  // A play belongs to the file it opened: one still fading out after the
  // picture changes never shows over the next picture.
  const [shown, setShown] = useState<{
    playback: AvatarAnimationPlayback;
    play: AvatarAnimationPlay;
  }>();
  useEffect(() => {
    if (!playback || !play || play.over) return;
    const src = URL.createObjectURL(playback.blob);
    const image = new Image();
    const { start, end, cancel } = avatarPlay(play, (phase) => {
      if (phase === "playing")
        setShown({ playback, play: { src, ending: false } });
      else {
        const next = phase && { playback, play: { src, ending: true } };
        setShown((current) => (current?.play.src === src ? next : current));
      }
      if (!phase) URL.revokeObjectURL(src);
    });
    // Decoded before it shows, so the still never gives way to a blank frame.
    image.src = src;
    void (
      typeof image.decode === "function"
        ? image.decode()
        : new Promise((done, fail) => {
            image.onload = done;
            image.onerror = fail;
          })
    ).then(() => start(playback.playMs), end);
    return () => {
      // Leaving early fades back at once, and lets go of the decoder.
      image.onload = null;
      image.onerror = null;
      image.removeAttribute("src");
      cancel();
    };
  }, [playback, play]);
  return playback && shown?.playback === playback ? shown.play : undefined;
}
