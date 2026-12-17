import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { writeClipboardText } from "../../shared/clipboard";
import {
  CopyIcon,
  CheckIcon,
  LinkIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog, type DialogProps } from "../../shared/design-system/ui/Dialog";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { listingInline } from "./listing-inline";

type Step = { title: string; detail?: string; command?: string };
export type PluginSetup = { id: string; name: string; steps: readonly Step[] };

export function pluginSetup(
  id: string,
  listing?: {
    name: string;
    setup?: readonly Step[];
  },
): PluginSetup {
  return { id, name: listing?.name ?? id, steps: listing?.setup ?? [] };
}

const Product = createContext<{
  header: HTMLDivElement | null;
  setReviewing(open: boolean): void;
} | null>(null);

// The listing owns its share URL, including any pinned release. The dialog
// supplies the same header slot for every marketplace.
export function PluginListingActions({ link }: { link: string }) {
  const product = useContext(Product);
  if (!product) return <PluginCopyButton kind="link" value={link} />;
  if (!product.header) return null;
  return createPortal(
    <PluginHeaderCopy kind="link" value={link} />,
    product.header,
  );
}

function PluginHeaderCopy({
  kind,
  value,
}: {
  kind: "link" | "setup";
  value: string;
}) {
  const label = kind === "link" ? "Copy link" : "Copy to clipboard";
  const notify = useToastNotification();
  const { copy, copied, pending, status } = useCopyFeedback({
    reportsRefusal: true,
  });
  const Icon = copied ? CheckIcon : kind === "link" ? LinkIcon : CopyIcon;
  return (
    <>
      <IconButton
        aria-label={label}
        title={label}
        hint="familiar"
        variant="glass"
        shape="round"
        size="compact"
        disabled={pending || copied}
        focusableWhenDisabled
        icon={<Icon size={16} aria-hidden="true" />}
        onClick={async () => {
          if ((await copy(() => writeClipboardText(value))) === "failed")
            notify(
              kind === "link"
                ? "Couldn’t copy the link. Try again."
                : "Couldn’t copy setup instructions. Try again.",
              "error",
            );
        }}
      />
      {status}
    </>
  );
}

function PluginCopyButton({
  kind,
  value,
}: {
  kind: "command" | "link";
  value: string;
}) {
  const label = kind === "link" ? "Copy link" : "Copy command";
  const Icon = kind === "link" ? LinkIcon : CopyIcon;
  const { copy, copied, failed, pending, status } = useCopyFeedback({
    reportsRefusal: true,
  });
  return (
    <>
      <Button
        variant="link"
        size="text"
        aria-label={label}
        disabled={pending || copied}
        focusableWhenDisabled
        onClick={() => void copy(() => writeClipboardText(value))}
      >
        <CopyLabel
          icon={<Icon size={16} aria-hidden="true" />}
          label={label}
          copied={copied}
          failed={failed}
        />
      </Button>
      {status}
    </>
  );
}

function PluginSetupSteps({ steps }: { steps: readonly Step[] }) {
  return (
    <ol className="m-0 grid list-decimal gap-4 pl-5 text-body-sm">
      {steps.map(({ title, detail, command }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Listing instructions are ordered and may repeat.
        <li key={index} className="min-w-0 break-words [&_a]:underline">
          <span className="font-medium">{listingInline(title)}</span>
          {typeof detail === "string" && detail && (
            <p className="m-0 text-secondary">{listingInline(detail)}</p>
          )}
          {typeof command === "string" && command && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-row)] bg-surface-inset p-3">
              <code className="min-w-0 whitespace-pre-wrap break-all">
                {command}
              </code>
              <PluginCopyButton kind="command" value={command} />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

// Keep the product mounted so its scroll position and the trigger survive.
export function usePluginReview(open: boolean) {
  const setReviewing = useContext(Product)?.setReviewing;
  useLayoutEffect(() => {
    if (!open || !setReviewing) return;
    setReviewing(true);
    return () => setReviewing(false);
  }, [open, setReviewing]);
}

export function PluginProductDialog(props: DialogProps) {
  const [reviewing, setReviewing] = useState(false);
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  return (
    <Product.Provider value={{ header, setReviewing }}>
      <Dialog
        {...props}
        suspended={reviewing || !!props.suspended}
        closeVariant="glass"
        headerActions={<div className="contents" ref={setHeader} />}
      />
    </Product.Provider>
  );
}

export function PluginSetupDialog({
  setup,
  container,
  visit = false,
  onDone,
  onDetails,
  enabled,
  finalFocus,
}: {
  setup: PluginSetup;
  container?: HTMLElement | undefined;
  visit?: boolean;
  onDone(): void;
  onDetails?: () => void;
  enabled?: boolean | undefined;
  finalFocus?: DialogProps["finalFocus"];
}) {
  const done = useRef<HTMLButtonElement>(null);
  const hasSteps = setup.steps.length > 0;
  const description = `${setup.name} is installed. Follow these steps to finish setup.`;
  const instructions = [
    description,
    ...setup.steps.map(({ title, detail, command }, index) =>
      [`${index + 1}. ${title}`, detail, command].filter(Boolean).join("\n"),
    ),
  ].join("\n\n");
  const state =
    enabled === undefined
      ? ""
      : `${setup.name} is ${enabled ? "enabled" : "disabled"}. `;
  return (
    <Dialog
      open
      title={
        onDetails ? (
          <span className="flex items-center gap-2 wrap-anywhere">
            <CheckIcon size={20} className="shrink-0" aria-hidden="true" />
            {setup.name} installed
          </span>
        ) : (
          `${setup.name} setup steps`
        )
      }
      description={
        onDetails
          ? state +
            (hasSteps
              ? "Follow these steps to finish setup."
              : "You can manage it in Plugins → Your plugins.")
          : undefined
      }
      closeVariant="glass"
      closeLabel="Dismiss"
      headerActions={
        hasSteps && <PluginHeaderCopy kind="setup" value={instructions} />
      }
      placement={container ? "inline" : "center"}
      container={container}
      visit={visit}
      size="medium"
      chromeSpacing="padded"
      onOpenChange={(open) => {
        if (!open) onDone();
      }}
      initialFocus={done}
      finalFocus={finalFocus ?? (() => null)}
      actions={
        <>
          {onDetails && (
            <Button onClick={onDetails}>View plugin details</Button>
          )}
          <Button ref={done} variant="prominent" onClick={onDone}>
            Close
          </Button>
        </>
      }
    >
      {hasSteps && <PluginSetupSteps steps={setup.steps} />}
    </Dialog>
  );
}
