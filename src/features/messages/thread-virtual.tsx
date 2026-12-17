import {
  createContext,
  forwardRef,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type MutableRefObject,
  type Ref,
  type RefObject,
} from "react";
import {
  Virtualizer,
  type CustomContainerComponentProps,
  type CustomItemComponentProps,
  type VirtualizerHandle,
  type VirtualizerProps,
} from "virtua";
import type { ChannelMessage } from "../relay/contracts";
import type { replyTree } from "./reply-tree";

export const THREAD_VIRTUALIZE_THRESHOLD = 40;

const OPEN_BUFFER_PX = 200;
const SCROLL_BUFFER_PX = 1600;

function afterIdle(callback: () => void) {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(callback, { timeout: 500 });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(callback, 50);
  return () => clearTimeout(id);
}

/** Virtua requires ResizeObserver with unobserve(); test stubs that omit it fall back cleanly. */
export function isThreadVirtualizerSupported(): boolean {
  return (
    typeof ResizeObserver !== "undefined" &&
    typeof ResizeObserver.prototype?.unobserve === "function"
  );
}

export function indexBranchUnreadCounts(
  replies: readonly ChannelMessage[],
  tree: Pick<ReturnType<typeof replyTree>, "ancestors">,
  hasBranches: boolean,
  isUnread: (id: string) => boolean,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (!hasBranches) return counts;
  for (const reply of replies) {
    const ancestors = tree.ancestors(reply.id);
    if (!ancestors.length || !isUnread(reply.id)) continue;
    for (const ancestor of ancestors) {
      counts.set(ancestor, (counts.get(ancestor) ?? 0) + 1);
    }
  }
  return counts;
}

export function computeKeptThreadIndices(
  itemIds: readonly string[],
  pinnedIds: ReadonlySet<string>,
  keepFirst: boolean,
  keepLast: boolean,
): number[] {
  const indices: number[] = [];
  const last = itemIds.length - 1;
  for (let index = 0; index < itemIds.length; index++) {
    const id = itemIds[index];
    if (
      (keepFirst && index === 0) ||
      (keepLast && index === last) ||
      (id !== undefined && pinnedIds.has(id))
    ) {
      indices.push(index);
    }
  }
  return indices;
}

function assignRef<T>(
  ref: Ref<T> | undefined,
  value: T | null,
): (() => void) | undefined {
  if (!ref) return undefined;
  if (typeof ref === "function") {
    const cleanup = ref(value);
    return typeof cleanup === "function" ? cleanup : undefined;
  }
  (ref as MutableRefObject<T | null>).current = value;
  return undefined;
}

function useMergedRef<T>(
  first: Ref<T> | undefined,
  second: Ref<T> | undefined,
): Ref<T> | undefined {
  const merged = useCallback(
    (node: T | null) => {
      const cleanFirst = assignRef(first, node);
      const cleanSecond = assignRef(second, node);
      if (cleanFirst || cleanSecond) {
        return () => {
          cleanFirst?.();
          cleanSecond?.();
        };
      }
    },
    [first, second],
  );
  if (!first) return second;
  if (!second) return first;
  return merged;
}

type ThreadVirtualListContextValue = {
  listRef: RefObject<HTMLOListElement | null>;
  className: string | undefined;
};

const ThreadVirtualListContext =
  createContext<ThreadVirtualListContextValue | null>(null);

const ThreadVirtualList = forwardRef<
  HTMLOListElement,
  CustomContainerComponentProps
>(function ThreadVirtualList({ children, style }, ref) {
  const context = useContext(ThreadVirtualListContext);
  const mergedRef = useMergedRef(ref, context?.listRef);
  return (
    <ol ref={mergedRef} className={context?.className} style={style}>
      {children}
    </ol>
  );
});

type ListItemElementProps = ComponentPropsWithoutRef<"li"> & {
  ref?: Ref<HTMLLIElement>;
};

const ThreadVirtualItem = forwardRef<HTMLLIElement, CustomItemComponentProps>(
  function ThreadVirtualItem({ children, style }, ref) {
    const isListItem =
      isValidElement<ListItemElementProps>(children) && children.type === "li";
    const childRef = isListItem ? children.props.ref : undefined;
    const mergedRef = useMergedRef(ref, childRef);
    if (isListItem) {
      const { style: childStyle, ref: _childRef, ...rest } = children.props;
      return (
        <li
          {...rest}
          ref={mergedRef}
          style={childStyle ? { ...childStyle, ...style } : style}
        />
      );
    }
    return (
      <li ref={ref} style={style}>
        {children}
      </li>
    );
  },
);

export function DeferredThreadVirtualizer<T>({
  listRef,
  listClassName,
  ...props
}: Omit<VirtualizerProps<T>, "bufferSize" | "as" | "item"> & {
  ref?: Ref<VirtualizerHandle>;
  listRef: RefObject<HTMLOListElement | null>;
  listClassName?: string | undefined;
}) {
  const [buffered, setBuffered] = useState(false);
  useEffect(() => afterIdle(() => setBuffered(true)), []);
  const contextValue = useMemo(
    () => ({ listRef, className: listClassName }),
    [listRef, listClassName],
  );
  return (
    <ThreadVirtualListContext.Provider value={contextValue}>
      <Virtualizer
        {...props}
        as={ThreadVirtualList}
        item={ThreadVirtualItem}
        bufferSize={buffered ? SCROLL_BUFFER_PX : OPEN_BUFFER_PX}
      />
    </ThreadVirtualListContext.Provider>
  );
}
