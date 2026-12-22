import { useState, type ComponentType } from "react";
import type { BrowserViewProps } from "../../features/browser/api";
import { ArrowSquareOutIcon } from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import type { OnlineDocument } from "./online-document";
import styles from "./OnlineDocument.module.css";

type PageMode = "view" | "edit";

const APPS: Record<
  OnlineDocument["service"],
  Record<OnlineDocument["kind"], string>
> = {
  google: {
    document: "Google Docs",
    spreadsheet: "Google Sheets",
    presentation: "Google Slides",
    file: "Google Drive",
  },
  microsoft: {
    document: "Word",
    spreadsheet: "Excel",
    presentation: "PowerPoint",
    file: "OneDrive",
  },
  github: {
    document: "GitHub",
    spreadsheet: "GitHub",
    presentation: "GitHub",
    file: "GitHub",
  },
};

const STORAGE: Record<OnlineDocument["service"], string> = {
  google: "buzz.online-documents.google",
  microsoft: "buzz.online-documents.microsoft",
  github: "buzz.online-documents.github",
};

const MODES: readonly { value: PageMode; label: string }[] = [
  { value: "view", label: "View" },
  { value: "edit", label: "Edit" },
];

function viewTarget(
  doc: OnlineDocument,
  mode: PageMode,
  edited: ReadonlySet<string>,
) {
  if (doc.viewUrl && mode === "view") {
    return {
      mode: "view" as const,
      url: doc.viewUrl,
      park: !edited.has(doc.viewUrl),
    };
  }
  return {
    mode: "edit" as const,
    url: doc.url,
    park: !edited.has(doc.url),
  };
}

export function OnlineDocumentView({
  doc,
  shared,
  View,
  edited,
  onEdit,
}: {
  doc: OnlineDocument;
  shared: string;
  View: ComponentType<BrowserViewProps>;
  edited: ReadonlySet<string>;
  onEdit: (viewUrl: string) => void;
}) {
  const [mode, setMode] = useState<PageMode>("view");
  const target = viewTarget(doc, mode, edited);

  return (
    <div className={styles.container}>
      <div className={styles.bar}>
        {doc.viewUrl && (
          <fieldset className={styles.modes} aria-label="Page mode">
            {MODES.map(({ value, label }) => (
              <Button
                key={value}
                size="xs"
                variant={target.mode === value ? "subtle" : "ghost"}
                aria-pressed={target.mode === value}
                onClick={() => {
                  if (value === "edit" && doc.viewUrl) onEdit(doc.viewUrl);
                  setMode(value);
                }}
              >
                {label}
              </Button>
            ))}
          </fieldset>
        )}
        <a
          className={`${styles.open} text-label-sm`}
          href={shared}
          target="_blank"
          rel="noreferrer noopener"
        >
          Open in browser
          <ArrowSquareOutIcon size={14} aria-hidden={true} />
        </a>
      </div>
      <div className={styles.view}>
        <View
          key={target.url}
          url={target.url}
          storage={STORAGE[doc.service]}
          label={APPS[doc.service][doc.kind]}
          park={target.park}
        />
      </div>
    </div>
  );
}
