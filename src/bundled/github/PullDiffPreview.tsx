import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  CardSizes,
  LinkPreviewProps,
} from "../../features/conversation/contracts";
import {
  GitPullRequestIcon,
  XIcon,
} from "../../shared/design-system/icons/index";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { LazyDiffViewer as DiffViewer } from "../diffs/LazyDiffViewer";
import { RAIL_LINES, SMALL_LINES } from "./CodePreview";
import styles from "./CodePreview.module.css";
import { OutputTooLarge } from "./gh";
import {
  findDiffFilePatch,
  parsePullDiffLink,
  sliceDiffPatch,
  type DiffLines,
  type PullDiffLink,
  type SlicedDiff,
} from "./pull-diff-link";
import { patchFilePath, splitPatch } from "./PullFiles";
import type { PullStates } from "./pull-states";

/** How long a rail card reuses already-loaded PR details before reading again. */
const DETAILS_MAX_AGE_MS = 5 * 60_000;
/** Bounded backoff delays (ms) for retrying a transient diff read failure. */
export const RETRY_DELAYS_MS = [15_000, 60_000] as const;

function diffLineSpan(lines: DiffLines): number | undefined {
  return lines.start.side === lines.end.side
    ? Math.abs(lines.end.line - lines.start.line) + 1
    : undefined;
}

function linesLabel({ start, end }: DiffLines): string {
  const first = Math.min(start.line, end.line);
  const last = Math.max(start.line, end.line);
  return first === last ? `${first}` : `${first}–${last}`;
}

/** A PR diff line link prefers small when its range fits in 3 lines on one
 * side, and large otherwise — matching `codeCardSizes`. */
export function diffCardSizes(url: string): CardSizes {
  const lines = parsePullDiffLink(url)?.lines;
  const span = lines && diffLineSpan(lines);
  return {
    small: true,
    large: { aspect: 1.6 },
    prefer: span !== undefined && span <= SMALL_LINES ? "small" : "large",
  };
}

/** A PR diff line link's card in the message's preview rail: a bar naming the
 * file and PR, then up to `RAIL_LINES` (large) or `SMALL_LINES` (small)
 * highlighted diff lines sliced from the cached PR diff. Clicking opens the PR
 * panel straight to Changes at those lines. */
export function PullDiffRailCard({
  url,
  open,
  dismiss,
  report,
  size,
  states,
}: LinkPreviewProps & { states: PullStates }) {
  const link = useMemo(() => parsePullDiffLink(url), [url]);
  return link?.lines ? (
    <DiffRailCard
      url={url}
      link={link}
      lines={link.lines}
      open={open}
      dismiss={dismiss}
      report={report}
      large={size === "large"}
      states={states}
    />
  ) : null;
}

type CardState = "loading" | "empty" | "failed" | SlicedDiff;

function DiffRailCard({
  url,
  link,
  lines,
  open,
  dismiss,
  report,
  large,
  states,
}: Pick<LinkPreviewProps, "url" | "open" | "dismiss" | "report"> & {
  link: PullDiffLink;
  lines: DiffLines;
  large: boolean;
  states: PullStates;
}) {
  const pullUrl = link.reference.url;
  const maxLines = large ? RAIL_LINES : SMALL_LINES;
  const notify = useToastNotification();
  // Watch diffDrops and head via watch (no extra poll loop) and observe
  // failing-state transitions (which pull-states delivers to observers).
  const subscribe = useCallback(
    (listener: () => void) => {
      const unwatch = states.watch(pullUrl, listener, "state", {
        polling: () => Infinity,
      });
      const unobserve = states.observe(listener);
      return () => {
        unwatch();
        unobserve();
      };
    },
    [states, pullUrl],
  );
  const snapshot = useSyncExternalStore(subscribe, () => {
    const held = states.get(pullUrl);
    const failing = Boolean(states.readAt(pullUrl)?.error);
    return `${states.diffDrops(pullUrl)}:${typeof held === "object" ? (held.head ?? "") : ""}:${failing ? "1" : "0"}`;
  });
  const [dropsStr = "0", head = "", failingStr = "0"] = snapshot.split(":");
  const drops = Number(dropsStr);
  const prFailing = failingStr === "1";
  const loadedRef = useRef<
    { head: string; drops: number; url: string; maxLines: number } | undefined
  >(undefined);
  const [retries, setRetries] = useState(0);
  const [state, setState] = useState<CardState>("loading");
  // Reset bounded retries whenever the store's PR snapshot changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset retry budget on snapshot change.
  useEffect(() => {
    setRetries(0);
  }, [snapshot, url]);
  // Bounded retry for transient diff-only failures where the PR state itself
  // did not change and the store will not emit another notification.
  useEffect(() => {
    if (state !== "failed" || prFailing) return;
    const delay = RETRY_DELAYS_MS[retries];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      setRetries((count) => count + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [state, prFailing, retries]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-read on snapshot change or bounded retry.
  useEffect(() => {
    if (prFailing) {
      loadedRef.current = undefined;
      setState("failed");
      return;
    }
    const loaded = loadedRef.current;
    if (
      loaded &&
      loaded.url === url &&
      loaded.maxLines === maxLines &&
      loaded.drops === drops &&
      (!head || loaded.head === head)
    )
      return;
    let live = true;
    setState("loading");
    void (async () => {
      const read = await states.read(pullUrl, {
        maxAge: DETAILS_MAX_AGE_MS,
        level: "details",
      });
      if (read.error) {
        if (live) {
          loadedRef.current = undefined;
          setState("failed");
        }
        return;
      }
      const checklist =
        typeof read.state === "object"
          ? read.state.details?.checklist
          : undefined;
      if (!checklist) {
        if (live) {
          loadedRef.current = undefined;
          setState("empty");
        }
        return;
      }
      const diff = await states.diff(pullUrl, {
        repository: link.reference.repository,
        base: checklist.base,
        head: checklist.head,
        merged:
          checklist.state === "merged"
            ? Number(link.reference.label.slice(1))
            : undefined,
      });
      const parts = splitPatch(diff).map((patch) => ({
        patch,
        path: patchFilePath(patch),
      }));
      const found = await findDiffFilePatch(
        parts,
        link.fileHash,
        lines.start.side,
      );
      if (!live) return;
      const sliced = found
        ? sliceDiffPatch(found.patch, found.path, lines, maxLines)
        : undefined;
      loadedRef.current = {
        head: checklist.head,
        drops,
        url,
        maxLines,
      };
      setState(sliced ?? "empty");
    })().catch((error: unknown) => {
      if (!live) return;
      loadedRef.current = undefined;
      setState(error instanceof OutputTooLarge ? "empty" : "failed");
    });
    return () => {
      live = false;
    };
  }, [
    states,
    pullUrl,
    url,
    link,
    lines,
    maxLines,
    drops,
    head,
    prFailing,
    retries,
  ]);

  useLayoutEffect(() => {
    report?.(
      state === "loading"
        ? "loading"
        : state === "empty" || state === "failed"
          ? "empty"
          : "found",
    );
  }, [report, state]);

  if (state === "empty" || state === "failed") return null;
  const sliced = typeof state === "object" ? state : undefined;
  const fileName = sliced?.path.split("/").at(-1);
  const title = fileName
    ? `${fileName}:${linesLabel(lines)}`
    : `${link.reference.repository.slice(link.reference.repository.indexOf("/") + 1)}${link.reference.label}:${linesLabel(lines)}`;
  const where = `${link.reference.repository}${link.reference.label}`;
  const smallLines = Math.min(
    sliced?.lineCount ?? diffLineSpan(lines) ?? SMALL_LINES,
    SMALL_LINES,
  );
  return (
    <div
      className={styles.railCard}
      data-size={large ? undefined : "small"}
      data-lines={large ? undefined : smallLines}
    >
      <a
        className={styles.railLink}
        href={url}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => {
          // Tauri's external-link opener skips Command-clicks.
          if (event.metaKey && event.button === 0 && isTauri()) {
            event.preventDefault();
            void invoke("plugin:opener|open_url", { url }).catch(() => {});
            return;
          }
          // A modified click keeps the browser's own meaning.
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            open()
          )
            event.preventDefault();
        }}
      >
        <span className={styles.railBar}>
          <GitPullRequestIcon size={16} aria-hidden="true" />
          <span className={styles.railTitle}>{title}</span>
          <span className={styles.railWhere}>{where}</span>
        </span>
        <span className={styles.railCode} inert={Boolean(sliced)}>
          {sliced && (
            <DiffViewer
              content={sliced.patch}
              files={sliced.files}
              hideFileHeader
              hideHunkSeparators
            />
          )}
        </span>
      </a>
      {dismiss && (
        <span className={styles.railRemove}>
          <IconButton
            aria-label="Remove preview"
            title="Remove preview"
            size="sm"
            icon={<XIcon />}
            onClick={() => {
              dismiss().catch(() =>
                notify("Couldn’t remove the preview.", "error"),
              );
            }}
          />
        </span>
      )}
    </div>
  );
}
