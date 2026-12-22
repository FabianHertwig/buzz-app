import { useState } from "react";
import { Button } from "../shared/design-system/ui/Button";
import { Tooltip } from "../shared/design-system/ui/Tooltip";

function shortened(value: string, length: number) {
  return value.length > length * 2 + 1
    ? `${value.slice(0, length)}…${value.slice(-length)}`
    : value;
}

function sourceLabel(source: string) {
  if (!source.includes(" · ") && URL.canParse(source)) {
    const url = new URL(source);
    if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  }
  return shortened(source, 14);
}

function CheckoutValue({ value, label }: { value: string; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      content={value}
      open={open}
      onOpenChange={setOpen}
      closeOnClick={false}
    >
      <Button
        variant="plain"
        style={{ cursor: "default" }}
        size="inline"
        aria-label={value}
        onClick={() => setOpen(true)}
      >
        <span className="whitespace-normal wrap-anywhere">{label}</span>
      </Button>
    </Tooltip>
  );
}

export function checkoutDescription(
  summary:
    | {
        id: string;
        source: string;
        release?: { label: string; value: string } | undefined;
      }
    | undefined,
  description?: string,
) {
  if (!summary) return description;
  const { id, source, release } = summary;
  return (
    <span className="grid min-w-0 gap-2">
      <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-metadata wrap-anywhere">
        <span>
          Plugin ID <code className="text-secondary">{id}</code>
        </span>
        <span>
          Source{" "}
          <CheckoutValue
            key={source}
            value={source}
            label={sourceLabel(source)}
          />
        </span>
        {release && (
          <span>
            {release.label}{" "}
            <CheckoutValue
              key={release.value}
              value={release.value}
              label={shortened(release.value, 8)}
            />
          </span>
        )}
      </span>
      {description}
    </span>
  );
}
