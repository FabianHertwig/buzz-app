import {
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ChannelLifecycleCapability } from "../relay/channel-lifecycle";
import { idleJoin } from "../relay/channel-join";
import { Button } from "../../shared/design-system/ui/Button";
import { RequestedReceipt } from "../../shared/RequestedReceipt";
import styles from "./Messages.module.css";

const noSubscription = () => () => {};

/** Archived and read-only channels share the public preview's lower notice.
 * Public previews offer Join; the admission role determines whether joining enables composition.
 * Confirmed membership can unmount this notice before its run settles, so the
 * page records the join intent when the run starts, not when it resolves. */
export function ChannelJoinNotice({
  channelId,
  ready = true,
  showArchivedWhileLoading = false,
  lifecycle,
  joinable,
  guest = false,
  archived = false,
  place = "channel",
  joinRole,
  onJoin,
  onJoinEnded,
  onReceiptRemoved,
  onHeightChange,
  archivedMessage,
  children,
}: {
  channelId: string;
  ready?: boolean;
  showArchivedWhileLoading?: boolean;
  lifecycle?: ChannelLifecycleCapability | undefined;
  joinable: boolean;
  guest?: boolean;
  archived?: boolean;
  place?: "chat" | "channel";
  joinRole?: "member" | "guest" | undefined;
  onJoin(): void;
  /** The channel's join failed or waits for its membership authority, so it
   * may not land while the person is here: drop any intent to focus after it.
   * Every open notice for the channel hears it, not only the one that asked. */
  onJoinEnded?(): void;
  /** The receipt held focus when it went, because the request was decided or
   * the notice closed: the host moves focus to what the person can now use,
   * its composer or, while read-only, its history. A person who moved focus
   * elsewhere hears nothing. It names the channel the receipt was for, so a
   * host that has since moved on can ignore it. */
  onReceiptRemoved?(channelId: string): void;
  onHeightChange?(height: number): void;
  archivedMessage?: string | undefined;
  /** The host owns archive recovery and its confirmation. */
  children?: ReactNode;
}) {
  const notice = useRef<HTMLElement>(null);
  const [revealedChannel, setRevealedChannel] = useState<string>();
  const visible =
    (archived && showArchivedWhileLoading) ||
    ready ||
    revealedChannel === channelId;
  useEffect(() => {
    if (ready) setRevealedChannel(channelId);
  }, [ready, channelId]);
  useLayoutEffect(() => {
    const element = notice.current;
    if (!element || !onHeightChange) return;
    const measure = () =>
      onHeightChange(Math.ceil(element.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onHeightChange]);
  // The lifecycle owns this visit's join of the channel: its progress, its
  // error and a request waiting for the channel's membership authority. This
  // notice renders that and keeps no copy, so every view of the channel (the
  // preview, a thread) agrees and none sends a second request. The join also
  // belongs to the channel, so closing the view that clicked Join leaves it
  // running for the others.
  const joinState = useSyncExternalStore(
    lifecycle?.subscribe ?? noSubscription,
    () => lifecycle?.joinState(channelId) ?? idleJoin,
  );
  useEffect(() => lifecycle?.watchJoin(channelId), [lifecycle, channelId]);
  const requested = joinState.status === "requested";
  const pending = joinState.status === "pending";
  const showsReceipt = requested && !archived;
  const error =
    joinState.status !== "failed"
      ? undefined
      : joinState.unconfirmed
        ? "Join may have taken effect, but it is not confirmed yet. Try again to check."
        : (joinState.error ?? `Couldn’t join this ${place}.`);
  // A join that did not land (it failed, or waits for approval) leaves no
  // intent in any view to move focus once membership arrives later.
  const ended = useRef(onJoinEnded);
  ended.current = onJoinEnded;
  useEffect(() => {
    if (joinState.status === "requested" || joinState.status === "failed")
      ended.current?.();
  }, [joinState]);
  // Join keeps focus while it loads. When the receipt replaces it, the
  // button's ref detaches before it leaves the page: if it held focus then,
  // the receipt takes it. A view whose Join was not focused, or whose person
  // has moved on, keeps where they are.
  const joinElement = useRef<HTMLButtonElement | null>(null);
  const receipt = useRef<HTMLParagraphElement | null>(null);
  const removed = useRef(onReceiptRemoved);
  removed.current = onReceiptRemoved;
  const shown = useRef(channelId);
  shown.current = channelId;
  // The channel the receipt was attached for: when it goes with a navigation,
  // the props already name the next one.
  const receiptChannel = useRef(channelId);
  const receiptRef = useCallback((element: HTMLParagraphElement | null) => {
    if (element) {
      receipt.current = element;
      receiptChannel.current = shown.current;
      return;
    }
    // Detached before the receipt leaves the page: still focused, it is
    // the focus that goes.
    const gone = receipt.current;
    receipt.current = null;
    if (gone && document.activeElement === gone)
      removed.current?.(receiptChannel.current);
  }, []);
  const handOffFocus = useRef(false);
  const joinButton = useCallback((element: HTMLButtonElement | null) => {
    if (element) {
      joinElement.current = element;
      // Refs that re-attach in place are not the button leaving.
      handOffFocus.current = false;
    } else if (
      joinElement.current &&
      document.activeElement === joinElement.current
    )
      handOffFocus.current = true;
  }, []);
  useLayoutEffect(() => {
    if (!requested) return;
    if (handOffFocus.current) receipt.current?.focus();
    handOffFocus.current = false;
  }, [requested]);
  const join = () => {
    if (!lifecycle || pending || requested) return;
    onJoin();
    lifecycle.join(channelId);
  };
  const readOnly = guest || joinRole === "guest";
  const canJoin = !archived && !guest && joinable && !!lifecycle?.available;
  return (
    <section
      ref={notice}
      aria-label={
        archived
          ? `Archived ${place}`
          : readOnly
            ? `Read-only ${place}`
            : place === "chat"
              ? "Chat preview"
              : "Channel preview"
      }
      aria-hidden={!visible}
      inert={!visible}
      className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-3"
    >
      <div
        key={channelId}
        data-ready={visible}
        className={`${styles.channelJoinSurface} pointer-events-auto flex w-fit max-w-full flex-wrap items-center justify-center gap-2 p-1.5`}
      >
        <RequestedReceipt
          receiptRef={receiptRef}
          className="max-w-md px-2 text-center"
        >
          {showsReceipt ? "Join requested" : undefined}
        </RequestedReceipt>
        {!showsReceipt && (
          <p
            className={`max-w-md px-2 text-center text-body-sm text-subtle${archived && archivedMessage ? " my-2" : ""}`}
          >
            {archived
              ? (archivedMessage ?? `This ${place} is archived`)
              : readOnly
                ? joinRole === "guest"
                  ? `This ${place} is read-only${canJoin ? ". Join to keep it in your sidebar and appear as a viewer." : ""}`
                  : "Read-only access"
                : canJoin
                  ? `Join ${place} to send messages`
                  : `You’re previewing this ${place}`}
          </p>
        )}
        {canJoin && !requested && (
          <Button
            ref={joinButton}
            size="sm"
            variant="prominent"
            loading={pending}
            onClick={join}
          >
            Join
          </Button>
        )}
        {archived && children}
        {canJoin && error && (
          <p
            className="max-w-sm basis-full px-2 pb-1 text-body-sm text-danger"
            role="alert"
          >
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
