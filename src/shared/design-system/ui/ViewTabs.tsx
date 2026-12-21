import {
  type ComponentProps,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";
import { motion } from "motion/react";
import { ReorderItem, ReorderList } from "./Reorder";

export type ViewTab = {
  id: string;
  label: ReactNode;
  /** Read aloud when a move is announced. */
  name: string;
};

/**
 * Quiet text tabs that switch what one list shows: words until chosen, then a
 * soft fill, with no dots, colors or counts. They scroll sideways and never
 * wrap. `first` stays put; with `onReorder` the rest take the person's own
 * order. The list they change stays in the page, so each is a pressed button
 * rather than a tab with a panel of its own.
 */
export function ViewTabs({
  first,
  tabs,
  value,
  onValueChange,
  onReorder,
  tabProps,
  ...props
}: {
  first?: ViewTab | undefined;
  tabs: readonly ViewTab[];
  value: string;
  onValueChange: (id: string) => void;
  onReorder?: ((ids: string[]) => void) | undefined;
  /** An id and what each tab controls, for the region it names. */
  tabProps?: (id: string) => { id?: string; "aria-controls"?: string };
} & Pick<ComponentProps<"fieldset">, "aria-label" | "onKeyDown">) {
  const row = useRef<HTMLFieldSetElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Keeps the chosen tab in view, also as the row's tabs change.
  useLayoutEffect(() => {
    row.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [value, tabs.length]);
  const buttonProps = (id: string) => ({
    ...tabProps?.(id),
    "aria-pressed": value === id,
    onClick: () => onValueChange(id),
  });
  const plain = (tab: ViewTab) => (
    <button
      key={tab.id}
      type="button"
      className="buzz-view-tab"
      {...buttonProps(tab.id)}
    >
      <span>{tab.label}</span>
    </button>
  );
  return (
    <motion.fieldset
      {...(props as object)}
      ref={row}
      layoutScroll
      data-buzz-ui=""
      className="buzz-view-tabs"
    >
      {first && plain(first)}
      {onReorder ? (
        <ReorderList
          as="div"
          axis="x"
          className="buzz-view-tabs-order"
          values={tabs.map(({ id }) => id)}
          labelOf={(id) => tabs.find((tab) => tab.id === id)?.name ?? id}
          onReorder={onReorder}
        >
          {tabs.map((tab) => (
            <ReorderItem
              key={tab.id}
              as="button"
              value={tab.id}
              className="buzz-view-tab"
              {...buttonProps(tab.id)}
            >
              <span>{tab.label}</span>
            </ReorderItem>
          ))}
        </ReorderList>
      ) : (
        tabs.map(plain)
      )}
    </motion.fieldset>
  );
}
