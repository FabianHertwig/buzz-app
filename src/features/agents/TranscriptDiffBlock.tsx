import { memo, useMemo, useState } from "react";
import { FileCodeIcon } from "../../shared/design-system/icons/index";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./ActivityTranscript.module.css";
import type { ParsedDiff } from "./transcript-presentation";
import { CopyTextButton, DiffCounts } from "./transcript-primitives";

const DIFF_LINE_LIMIT = 200;

export const TranscriptDiffBlock = memo(function TranscriptDiffBlock({
  diff,
}: {
  diff: ParsedDiff;
}) {
  const [showAll, setShowAll] = useState(false);
  const rawPatch = useMemo(
    () =>
      diff.lines
        .map((line) =>
          line.kind === "add"
            ? `+ ${line.text}`
            : line.kind === "remove"
              ? `- ${line.text}`
              : `  ${line.text}`,
        )
        .join("\n"),
    [diff.lines],
  );
  const hiddenCount =
    !showAll && diff.lines.length > DIFF_LINE_LIMIT
      ? diff.lines.length - DIFF_LINE_LIMIT
      : 0;
  const visibleLines = hiddenCount
    ? diff.lines.slice(0, DIFF_LINE_LIMIT)
    : diff.lines;

  return (
    <figure className={styles.diffPanel}>
      <figcaption className={`text-caption ${styles.diffHead}`}>
        <span className={styles.diffPath} title={diff.path}>
          <FileCodeIcon size={14} aria-hidden="true" />
          <span className={styles.diffFileName}>{diff.file}</span>
          {diff.dir && <span className={styles.diffDirName}>{diff.dir}</span>}
          {diff.isNew && <Badge tone="success">New</Badge>}
        </span>
        <span className={styles.diffCounts}>
          <DiffCounts added={diff.added} removed={diff.removed} />
          <CopyTextButton text={rawPatch} label="Copy diff" />
        </span>
      </figcaption>
      <div className={`${styles.mono} ${styles.diffBody}`}>
        {visibleLines.map((line, idx) => {
          const sign =
            line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
          if (!diff.hasLineNumbers) {
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: positional immutable diff lines
                key={idx}
                className={styles.diffLine}
                data-kind={line.kind}
              >
                {`${sign} ${line.text}`}
              </div>
            );
          }
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: positional immutable diff lines
              key={idx}
              className={styles.diffLine}
              data-kind={line.kind}
              data-numbered="true"
            >
              <span className={styles.diffNum}>{line.oldLine ?? ""}</span>
              <span className={styles.diffNum}>{line.newLine ?? ""}</span>
              <span className={styles.diffSign}>{sign}</span>
              <span>{line.text}</span>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <div className={styles.diffMore}>
          <Button
            size="xs"
            variant="outline-subtle"
            onClick={() => setShowAll(true)}
          >
            Show all {diff.lines.length} lines ({hiddenCount} more)
          </Button>
        </div>
      )}
    </figure>
  );
});
