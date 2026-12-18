import { listingImageUrl } from "../features/marketplace/media-url";
import {
  ArrowsOutIcon,
  CaretLeftIcon,
  CaretRightIcon,
} from "../shared/design-system/icons";
import { useRef, useState } from "react";
import type { PublisherMarketplaceListing } from "../features/marketplace/publisher-catalog";
import {
  ImageViewer,
  ImageViewerFrame,
} from "../features/messages/ImageViewer";
import { MediaReviewFrame } from "../features/messages/MediaReviewFrame";
import { useMediaControls } from "../features/messages/use-media-controls";
import { useMediaCorners } from "../features/messages/use-media-corners";
import { VideoControls, VideoPlayer } from "../features/messages/VideoPlayer";
import videoStyles from "../features/messages/VideoPlayer.module.css";
import { IconButton } from "../shared/design-system/ui/IconButton";
import styles from "./Settings.module.css";

type PluginMedia = Pick<
  PublisherMarketplaceListing,
  "name" | "demo" | "artwork" | "screenshots"
>;

export function MarketplaceMediaCarousel({
  listing,
  bundled = false,
}: {
  listing: PluginMedia;
  bundled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const screenshots = (listing.screenshots ?? []).flatMap(
    ({ url, caption }) => {
      const src = listingImageUrl(url);
      return src && !failedUrls.includes(src) ? [{ url: src, caption }] : [];
    },
  );
  const videoCount = listing.demo ? 1 : 0;
  const count = videoCount + screenshots.length;
  if (!count && (!listing.artwork || failedUrls.includes(listing.artwork)))
    return null;

  const active = count ? index % count : 0;
  const screenshot = screenshots[active - videoCount];
  const title = screenshot
    ? screenshot.caption ||
      `${listing.name} screenshot ${active - videoCount + 1}`
    : undefined;
  const move = (offset: number) =>
    setIndex((current) => ((current % count) + offset + count) % count);
  return (
    <section
      aria-label={`${listing.name} media`}
      onKeyDown={(event) => {
        // Portalled media still bubbles Escape through the plugin dialog.
        if (!open || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }}
      className={`grid min-w-0 gap-1 ${styles.publisherMediaCarousel}`}
    >
      <MarketplaceDemo
        key={screenshot?.url ?? listing.demo}
        open={open}
        setOpen={setOpen}
        onImageError={(url) => {
          setOpen(false);
          setFailedUrls((urls) => [...urls, url]);
          setIndex(0);
        }}
        listing={
          screenshot
            ? { ...listing, artwork: screenshot.url, demo: undefined }
            : listing
        }
        {...(title && { title })}
        caption={screenshot?.caption}
        bundled={bundled}
      />
      {count > 1 && (
        <div className="flex items-center justify-center gap-2">
          <IconButton
            size="compact"
            variant="ghost"
            aria-label="Previous media"
            icon={<CaretLeftIcon size={16} />}
            onClick={() => move(-1)}
          />
          <span className="text-caption text-secondary" aria-live="polite">
            {active + 1} / {count}
          </span>
          <IconButton
            size="compact"
            variant="ghost"
            aria-label="Next media"
            icon={<CaretRightIcon size={16} />}
            onClick={() => move(1)}
          />
        </div>
      )}
    </section>
  );
}

function MarketplaceDemo({
  open,
  setOpen,
  onImageError,
  listing: { name, artwork, demo },
  title = `${name} demo`,
  caption,
  bundled = false,
}: {
  listing: PluginMedia;
  open: boolean;
  onImageError: (url: string) => void;
  setOpen: (open: boolean) => void;
  title?: string;
  caption?: string | undefined;
  bundled?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [inlineFailed, setInlineFailed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState<string>();
  const captionCorners = useMediaCorners();
  const inlineStage = useRef<HTMLDivElement>(null);
  const controlsIdle = useMediaControls(inlineStage, demo);
  const inlineVideo = useRef<HTMLVideoElement>(null);
  const initialTime = useRef(0);
  const frame = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!artwork && !demo) return null;

  const openViewer = () => {
    initialTime.current = inlineVideo.current?.currentTime ?? 0;
    inlineVideo.current?.pause();
    setFailed(false);
    setOpen(true);
  };

  return (
    <>
      {demo ? (
        <section
          ref={inlineStage}
          className={styles.pluginInlineDemo}
          style={{ aspectRatio }}
          data-controls-idle={controlsIdle || undefined}
          data-color-mode="dark"
          aria-label={title}
        >
          {inlineFailed ? (
            <a href={demo} target="_blank" rel="noreferrer">
              Open demo in browser
            </a>
          ) : (
            <>
              {/* biome-ignore lint/a11y/useMediaCaption: Catalog demo metadata has no caption track field. */}
              <video
                ref={inlineVideo}
                src={demo}
                poster={artwork}
                preload="metadata"
                playsInline
                onLoadedMetadata={({ currentTarget: video }) => {
                  if (video.videoWidth && video.videoHeight)
                    setAspectRatio(
                      `${video.videoWidth} / ${video.videoHeight}`,
                    );
                }}
                onError={() => setInlineFailed(true)}
              />
              <VideoControls videoRef={inlineVideo} inline />
            </>
          )}
          <span className={styles.pluginInlineDemoExpand}>
            <IconButton
              ref={trigger}
              size="compact"
              variant="media"
              aria-label="Open video in media viewer"
              title="Open video in media viewer"
              icon={<ArrowsOutIcon size={16} />}
              onClick={openViewer}
            />
          </span>
        </section>
      ) : (
        <button
          ref={trigger}
          type="button"
          aria-label={`Open ${title} image`}
          data-color-mode={caption ? "dark" : undefined}
          className={`relative block w-full cursor-pointer overflow-hidden rounded-lg bg-transparent p-0 ${styles.pluginMediaImage}`}
          onClick={openViewer}
        >
          <img
            referrerPolicy="no-referrer"
            onError={() => artwork && onImageError(artwork)}
            src={artwork}
            alt=""
            className="block w-full"
          />
          {caption && (
            <span
              ref={captionCorners}
              className={`${videoStyles.inlineOverlay} ${styles.publisherMediaCaption}`}
              title={caption}
              aria-hidden="true"
            >
              <span className="truncate">{caption}</span>
            </span>
          )}
        </button>
      )}
      {open &&
        (demo ? (
          <MediaReviewFrame
            title={title}
            label="Demo viewer"
            isVideo
            video={video}
            frame={frame}
            origin={undefined}
            restoreFocus={trigger}
            close={() => setOpen(false)}
          >
            {failed ? (
              <a href={demo} target="_blank" rel="noreferrer">
                Open demo in browser
              </a>
            ) : (
              <VideoPlayer
                source={demo}
                poster={artwork}
                initialTime={initialTime.current}
                videoRef={video}
                onTime={() => {}}
                onError={() => setFailed(true)}
              />
            )}
          </MediaReviewFrame>
        ) : (
          artwork &&
          (bundled ? (
            <ImageViewerFrame
              url={artwork}
              source={artwork}
              restoreFocus={trigger}
              name={title}
              onClose={() => setOpen(false)}
            />
          ) : (
            <ImageViewer
              restoreFocus={trigger}
              src={artwork}
              name={title}
              media={(url) => url}
              onClose={() => setOpen(false)}
            />
          ))
        ))}
    </>
  );
}
