import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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

type CardState = "loading" | "empty" | SlicedDiff;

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
  // Watch diffDrops and head without starting an extra poll loop: if any read
  // fails (e.g. sign-out) or the PR pushes a new head, refresh the snippet.
  const subscribe = useCallback(
    (listener: () => void) =>
      states.watch(pullUrl, listener, "state", { polling: () => Infinity }),
    [states, pullUrl],
  );
  const revision = useSyncExternalStore(subscribe, () => {
    const held = states.get(pullUrl);
    return `${states.diffDrops(pullUrl)}:${typeof held === "object" ? (held.head ?? "") : ""}`;
  });
  const [state, setState] = useState<CardState>("loading");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Re-read when the store drops the kept diff or records a new head.
  useEffect(() => {
    let live = true;
    setState("loading");
    void (async () => {
      const read = await states.read(pullUrl, {
        maxAge: DETAILS_MAX_AGE_MS,
        level: "details",
      });
      const checklist =
        typeof read.state === "object"
          ? read.state.details?.checklist
          : undefined;
      if (!checklist) {
        if (live) setState("empty");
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
      setState(sliced ?? "empty");
    })().catch(() => {
      if (live) setState("empty");
    });
    return () => {
      live = false;
    };
  }, [states, pullUrl, link, lines, maxLines, revision]);

  useLayoutEffect(() => {
    report?.(
      state === "loading" ? "loading" : state === "empty" ? "empty" : "found",
    );
  }, [report, state]);

  if (state === "empty") return null;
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
