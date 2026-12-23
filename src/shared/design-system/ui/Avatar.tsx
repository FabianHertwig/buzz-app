import "../styles/avatar-shape.css";
import "../styles/avatar-status.css";
import { Avatar as BaseAvatar } from "@base-ui/react/avatar";
import {
  createContext,
  useContext,
  type ReactNode,
  type ComponentProps,
} from "react";
import { useReadyImage } from "../useReadyImage";
import { oneOf, pluginProps, str } from "../plugin-props";
import { StillFrame, useFallbackDue, useStillFrame } from "./StillFrame";

import { badgeCutoutPath } from "./agent-thinking/badge-cutout-geometry";
import { Tooltip } from "./Tooltip";

/** The host may supply artwork for recognized sources; unknown images keep normal loading. */
export const AvatarArtworkContext = createContext<
  ((src: string) => ReactNode) | null
>(null);

type AvatarSize =
  | "tiny"
  | "compact"
  | "small"
  | "default"
  | "large"
  | "xlarge"
  | "fill";

function AvatarArtwork({
  src,
  fallback,
  loading,
}: {
  src: string;
  fallback: ReactNode;
  loading: "eager" | "lazy" | undefined;
}) {
  const { status, failing, image } = useReadyImage(src, loading);
  const fallbackDue = useFallbackDue(status, failing);
  // data-avatar-fallback: see `.buzz-avatar:has(> [data-avatar-fallback])`.
  const initial = (
    <span aria-hidden="true" data-avatar-fallback="">
      {fallback}
    </span>
  );
  if (status === "failed") return initial;
  return (
    <>
      <img
        {...image}
        data-loaded={status === "loaded" ? "true" : undefined}
        alt=""
        referrerPolicy="no-referrer"
      />
      {fallbackDue && initial}
    </>
  );
}

export function Avatar({
  src,
  alt,
  fallback,
  fallbackContent,
  decorativeInitial = false,
  fallbackSurface = "subtle",
  artworkSurface = "subtle",
  size = "default",
  shape = "circle",
  statusBadge,
  statusTooltip,
  statusBadgeSize = "default",
  loading,
  animation,
}: {
  src?: string | null | undefined;
  alt: string;
  fallback: string;
  fallbackContent?: ReactNode;
  /** Keep the decorative letter out of selectable chip text. */
  decorativeInitial?: boolean;
  /** Neutral monograms, a stable categorical fill for a channel's identity,
   * or a quiet accent fill for an identity drawn as an icon. */
  fallbackSurface?:
    | "subtle"
    | "panel"
    | "accent"
    | "categorical-purple"
    | "categorical-blue"
    | "categorical-green"
    | "categorical-amber";
  /** Let cutout artwork reveal the surface behind it while fallbacks stay filled. */
  artworkSurface?: "subtle" | "transparent";
  size?: AvatarSize;
  shape?: "circle" | "squircle";
  statusBadge?: "online" | "away" | "offline" | undefined;
  /** Optional hint anchored to the presence dot. */
  statusTooltip?: string;
  /** Smaller presence badge and matching joins for large hover portraits. */
  statusBadgeSize?: "default" | "compact" | "small";
  /** Immediate visible editors may bypass lazy scheduling, never image readiness. */
  loading?: "eager" | "lazy";
  /** One decoded play of an animated picture, shown in place of `src`, which
   * stays mounted and returns if it fails; `ending` crossfades back to `src`. */
  animation?: { src: string; ending: boolean } | undefined;
}) {
  const renderArtwork = useContext(AvatarArtworkContext);
  const artwork = src ? renderArtwork?.(src) : undefined;
  const stillFrame = useStillFrame(src);
  const initial = Array.from(fallback.trim())[0]?.toUpperCase() || "?";
  const content =
    fallbackContent ??
    (decorativeInitial ? <span data-avatar-initial={initial} /> : initial);
  return (
    <span
      className="buzz-avatar-status"
      data-size={size}
      data-shape={shape}
      data-status={statusBadge}
      data-status-size={
        statusBadge && statusBadgeSize !== "default"
          ? statusBadgeSize
          : undefined
      }
    >
      <BaseAvatar.Root
        style={
          statusBadge && statusBadgeSize === "compact"
            ? {
                maskImage: `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 88"><path fill="white" d="${badgeCutoutPath(74.8, 74.8, 16, 16, 4.8, shape === "circle" ? 1 : 0, 1, shape)}"/></svg>`)}")`,
              }
            : undefined
        }
        data-buzz-ui=""
        className="buzz-avatar"
        data-size={size}
        data-avatar-shape={shape}
        data-fallback-surface={fallbackSurface}
        data-artwork-surface={artworkSurface}
        role={alt ? "img" : undefined}
        aria-label={
          alt ? `${alt}${statusBadge ? `, ${statusBadge}` : ""}` : undefined
        }
        aria-hidden={!alt || undefined}
      >
        {artwork ??
          (src && stillFrame ? (
            <StillFrame
              key={src}
              src={src}
              loading={loading}
              fallback={
                <span aria-hidden="true" data-avatar-fallback="">
                  {content}
                </span>
              }
            />
          ) : src ? (
            <AvatarArtwork
              key={src}
              src={src}
              fallback={content}
              loading={loading}
            />
          ) : (
            // data-avatar-fallback: see `.buzz-avatar:has(> [data-avatar-fallback])`.
            <span aria-hidden="true" data-avatar-fallback="">
              {content}
            </span>
          ))}
        {animation && (
          <img
            key={animation.src}
            src={animation.src}
            data-avatar-animation=""
            data-ending={animation.ending || undefined}
            alt=""
          />
        )}
      </BaseAvatar.Root>
      {statusBadge &&
        (statusTooltip ? (
          <Tooltip content={statusTooltip}>
            <span
              className="buzz-avatar-status-dot"
              data-status-tooltip=""
              aria-hidden="true"
            />
          </Tooltip>
        ) : (
          <span className="buzz-avatar-status-dot" aria-hidden="true" />
        ))}
    </span>
  );
}

export const plugin = pluginProps<ComponentProps<typeof Avatar>>()({
  src: str,
  alt: str.or(""),
  fallback: str.from("fallback", "alt").or(""),
  size: oneOf("tiny", "compact", "small", "default", "large", "fill").or(
    "default",
  ),
  shape: oneOf("circle", "squircle").or("circle"),
  fallbackSurface: oneOf(
    "subtle",
    "panel",
    "accent",
    "categorical-purple",
    "categorical-blue",
    "categorical-green",
    "categorical-amber",
  )
    .from("surface")
    .or("subtle"),
  statusBadge: oneOf("online", "away", "offline").from("status"),
  statusBadgeSize: oneOf("default", "small").from("statusSize").or("default"),
});
