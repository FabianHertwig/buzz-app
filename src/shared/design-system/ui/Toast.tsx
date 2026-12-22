import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Toaster, toast } from "sonner";
import { XIcon } from "../icons";
import { focusWithKeyboard } from "../useKeyboardFocusVisibility";
import { Button } from "./Button";
import { IconButton } from "./IconButton";

const ToastHost = createContext("");
/** Mounted toast hosts, newest last; imperative callers use the newest. */
const hosts: string[] = [];

/** Space reserved by mounted surfaces at the top window edge. */
const clearances = new Map<object, number>();
/** Each mounted toast host's always-present Sonner section. */
const viewports = new Set<HTMLElement>();
// Scoped to the toast host, not the root: a root custom property restyles the
// whole document, and the next layout read in that commit pays for it.
let publishQueued = false;
const writeClearance = (viewport: HTMLElement) => {
  const value = `${Math.max(0, ...clearances.values())}px`;
  if (viewport.style.getPropertyValue("--buzz-toast-top-clearance") !== value)
    viewport.style.setProperty("--buzz-toast-top-clearance", value);
};
// Publish once a commit's effects settle, so a surface replaced by one of the
// same height (switching channels) writes nothing.
const publishClearance = () => {
  if (publishQueued) return;
  publishQueued = true;
  queueMicrotask(() => {
    publishQueued = false;
    viewports.forEach(writeClearance);
  });
};
const attachViewport = (viewport: HTMLElement | null) => {
  if (!viewport) return;
  viewports.add(viewport);
  writeClearance(viewport);
  return () => {
    viewports.delete(viewport);
  };
};

const tabbable =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const focusRing = 4;
const underToast = (control: Element) => {
  const box = control.getBoundingClientRect();
  return [
    ...document.querySelectorAll(
      '[data-sonner-toast]:not([data-removed="true"])',
    ),
  ].some((card) => {
    const rect = card.getBoundingClientRect();
    return (
      rect.left < box.right + focusRing &&
      rect.right > box.left - focusRing &&
      rect.top < box.bottom + focusRing &&
      rect.bottom > box.top - focusRing
    );
  });
};

/** Keeps the stack below a mounted top-edge surface, such as the shell header.
 * Hidden surfaces take no room. */
export function useToastClearance(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const key = {};
    const measure = () => {
      const { bottom, height } = element.getBoundingClientRect();
      clearances.set(key, height ? bottom : 0);
      publishClearance();
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      clearances.delete(key);
      publishClearance();
    };
  }, [ref]);
}
type Tone = "error" | "warning" | "info" | "success";

/** Mount once in the host. Sonner owns announcements, expiry and swiping. */
export function ToastProvider({
  children,
  portalContainer,
}: {
  children: ReactNode;
  portalContainer?: HTMLElement | undefined;
}) {
  const id = useId();
  // WebKitGTK can crash while compositing an animated blur on a toast.
  const skipBlur =
    globalThis.navigator?.platform?.startsWith("Linux") &&
    navigator.vendor === "Apple Computer, Inc.";
  useEffect(() => {
    const modalOpen = () =>
      [
        ...document.querySelectorAll(
          '[aria-modal="true"]:not([data-ending-style])',
        ),
      ].at(-1);
    // Sonner's global hotkey must not bypass the host's modal focus boundary.
    const guardModal = (event: KeyboardEvent) => {
      if (event.code !== "F6" || !modalOpen()) return;
      event.stopPropagation();
      const cards = [
        ...document.querySelectorAll(
          "[data-reachable-over-modal]:not([inert])",
        ),
      ].map((card) => card.closest<HTMLElement>("[data-sonner-toast]"));
      const active = document.activeElement;
      const current = cards.findIndex((card) => card?.contains(active));
      const next = cards[current + 1];
      if (next) focusWithKeyboard(next);
      else if (current >= 0 && active instanceof HTMLElement) active.blur();
    };
    const keepModal = (event: FocusEvent) => {
      const { target, relatedTarget } = event;
      if (
        !(target instanceof HTMLElement) ||
        !(relatedTarget instanceof Element)
      )
        return;
      const card = target.closest("[data-sonner-toast]");
      const from = relatedTarget.closest("[data-sonner-toast]");
      if (
        !card ||
        card === from ||
        card.querySelector("[data-reachable-over-modal]") ||
        !from?.querySelector("[data-reachable-over-modal]") ||
        document.documentElement.dataset.keyboardNavigation === undefined ||
        !modalOpen()
      )
        return;
      event.stopPropagation();
      target.blur();
    };
    let noticeOver: Element | undefined;
    const revealReturn = async (target: HTMLElement, modal: Element) => {
      await new Promise(requestAnimationFrame);
      if (
        document.activeElement !== target ||
        document.documentElement.dataset.keyboardNavigation === undefined
      )
        return;
      const control = underToast(target)
        ? [...modal.querySelectorAll<HTMLElement>(tabbable)].find(
            (candidate) =>
              !underToast(candidate) &&
              !candidate.closest('[hidden], [inert], [aria-hidden="true"]') &&
              candidate.getClientRects().length > 0,
          )
        : target;
      if (control) focusWithKeyboard(control);
    };
    const trackReturn = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return;
      const card = target.closest("[data-sonner-toast]");
      if (card)
        noticeOver = card.querySelector("[data-reachable-over-modal]")
          ? modalOpen()
          : undefined;
      if (card) return;
      const modal = target.closest('[aria-modal="true"]');
      if (modal && modal === noticeOver) void revealReturn(target, modal);
      noticeOver = undefined;
    };
    window.addEventListener("keydown", guardModal, true);
    document.addEventListener("focusin", keepModal, true);
    document.addEventListener("focusin", trackReturn, true);
    return () => {
      window.removeEventListener("keydown", guardModal, true);
      document.removeEventListener("focusin", keepModal, true);
      document.removeEventListener("focusin", trackReturn, true);
    };
  }, []);
  useEffect(() => {
    hosts.push(id);
    return () => {
      hosts.splice(hosts.lastIndexOf(id), 1);
      for (const notice of toast.getToasts()) {
        if ("toasterId" in notice && notice.toasterId === id)
          toast.dismiss(notice.id);
      }
    };
  }, [id]);
  return (
    <ToastHost value={id}>
      {createPortal(
        <Toaster
          ref={attachViewport}
          id={id}
          position="top-right"
          swipeDirections={["left", "right"]}
          expand={false}
          visibleToasts={Infinity}
          hotkey={["F6"]}
          customAriaLabel="App notifications"
          className={
            skipBlur
              ? "buzz-toast-viewport buzz-toast-no-blur"
              : "buzz-toast-viewport"
          }
        />,
        portalContainer ?? document.body,
      )}
      {children}
    </ToastHost>
  );
}

type ToastCardProps = {
  /** `composer`: one quiet line tucked behind a composer's top edge. */
  variant?: "floating" | "composer";
  exiting?: boolean;
  reachableOverModal?: boolean | undefined;
  title: string;
  description?: string | undefined;
  /** Optional supporting detail between the message and its actions. */
  details?: ReactNode;
  children?: ReactNode;
  tone: Tone;
  closeLabel?: string;
  onClose?: (() => void) | undefined;
  /** Move focus to the close button, as when the action that held focus
   * has gone from the toast. */
  focusClose?: boolean | undefined;
  navigation?: { label: string; open(): void } | undefined;
};

function ToastCard({
  variant = "floating",
  exiting,
  reachableOverModal,
  title,
  description,
  details,
  children,
  tone,
  closeLabel = "Dismiss notification",
  onClose,
  focusClose,
  navigation,
}: ToastCardProps) {
  const titleId = useId();
  const descriptionId = useId();
  const card = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusClose) closeButton.current?.focus({ preventScroll: true });
  }, [focusClose]);
  useEffect(() => {
    const item = card.current?.closest<HTMLElement>("[data-sonner-toast]");
    if (exiting && reachableOverModal && item === document.activeElement)
      item?.blur();
  }, [exiting, reachableOverModal]);
  // A composer toast isn't swiped away, so Sonner leaves Escape to it.
  const closeOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || !onClose) return;
    event.stopPropagation();
    onClose();
  });
  useEffect(() => {
    if (variant !== "composer") return;
    const item = card.current?.closest<HTMLElement>("[data-sonner-toast]");
    item?.addEventListener("keydown", closeOnEscape);
    return () => item?.removeEventListener("keydown", closeOnEscape);
  }, [variant]);
  if (variant === "composer")
    return (
      <div
        ref={card}
        inert={exiting}
        aria-hidden={exiting}
        data-buzz-ui=""
        data-type={tone}
        className="buzz-toast buzz-toast-composer"
      >
        <span id={titleId} className="buzz-toast-title text-body-sm">
          {title}
        </span>
        {children}
        {onClose && (
          <IconButton
            ref={closeButton}
            size="xs"
            variant="ghost"
            aria-label={closeLabel}
            icon={<XIcon size={12} strokeWidth={1.5} aria-hidden="true" />}
            onClick={onClose}
          />
        )}
      </div>
    );
  return (
    <div
      ref={card}
      inert={exiting}
      aria-hidden={exiting}
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      data-buzz-ui=""
      data-type={tone}
      data-reachable-over-modal={reachableOverModal ? "" : undefined}
      className="buzz-toast floating-surface"
    >
      {navigation && (
        <button
          type="button"
          className="buzz-toast-open"
          aria-label={navigation.label}
          title={navigation.label}
          // WebKit Tabs past a button without an explicit tabindex unless the
          // OS enables full keyboard access; the body action is keyboard-first.
          tabIndex={0}
          onClick={navigation.open}
        />
      )}
      <div className="buzz-toast-heading">
        <div className="buzz-toast-message">
          <div id={titleId} className="buzz-toast-title text-label-sm">
            {title}
          </div>
          {description && (
            <p id={descriptionId} className="text-body-sm">
              {description}
            </p>
          )}
        </div>
        {onClose && (
          <div className="buzz-toast-dismiss">
            <IconButton
              size="xs"
              shape="round"
              variant="outline-subtle"
              aria-label={closeLabel}
              icon={<XIcon size={12} strokeWidth={1.5} aria-hidden="true" />}
              onClick={onClose}
            />
          </div>
        )}
      </div>
      {details && <div className="buzz-toast-details">{details}</div>}
      {children && <div className="buzz-toast-actions">{children}</div>}
    </div>
  );
}

// Updating Sonner's toast object restarts its timer. Keep live notice content
// in a small React store instead, rendered inside Sonner so swipe/focus events
// use its tree and cannot bubble into the originating composer or menu.
function noticeContent(initial: ToastCardProps) {
  let content: ToastCardProps = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => content,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (next: ToastCardProps | null) => {
      content = next ?? { ...content, exiting: true };
      for (const listener of listeners) listener();
    },
  };
}

function NoticeContent({
  source,
}: {
  source: ReturnType<typeof noticeContent>;
}) {
  const content = useSyncExternalStore(source.subscribe, source.getSnapshot);
  return <ToastCard {...content} />;
}

/** A notice lives with its source; removing it clears its floating presentation. */
export function ToastNotice({
  title,
  description,
  details,
  children,
  onDismiss,
  closeLabel = "Dismiss notification",
  timeout = 0,
  tone = "error",
  navigation,
  reachableOverModal,
}: {
  title: string;
  description?: string;
  details?: ReactNode;
  children?: ReactNode;
  onDismiss?: () => void;
  closeLabel?: string;
  /** Zero keeps recovery visible until its source resolves or explicitly dismisses. */
  timeout?: number;
  tone?: Tone;
  navigation?: ToastCardProps["navigation"];
  reachableOverModal?: boolean;
}) {
  const id = useId();
  const toasterId = useContext(ToastHost);
  const [source] = useState(() =>
    noticeContent({ title, description, details, tone, children }),
  );
  const dismissed = useEffectEvent(() => onDismiss?.());
  const dismissible = timeout > 0 || !!onDismiss;
  const closeNotice = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    let active = true;
    let closed = false;
    const onClose = () => {
      if (!active || closed) return;
      closed = true;
      source.update(null);
      dismissed();
    };
    closeNotice.current = onClose;
    toast.custom(() => <NoticeContent source={source} />, {
      id,
      toasterId,
      duration: Infinity,
      onDismiss: onClose,
      onAutoClose: onClose,
    });
    return () => {
      active = false;
      closeNotice.current = undefined;
      source.update(null);
      toast.dismiss(id);
    };
  }, [id, toasterId, source]);
  useEffect(() => {
    toast.custom(() => <NoticeContent source={source} />, {
      id,
      toasterId,
      duration: timeout > 0 ? timeout : Infinity,
      dismissible,
    });
  }, [id, toasterId, timeout, dismissible, source]);
  useEffect(() => {
    source.update({
      title,
      description,
      details,
      tone,
      children,
      closeLabel,
      navigation,
      reachableOverModal,
      onClose: dismissible
        ? () => {
            toast.dismiss(id);
            closeNotice.current?.();
          }
        : undefined,
    });
  }, [
    source,
    id,
    title,
    description,
    details,
    tone,
    children,
    closeLabel,
    dismissible,
    navigation,
    reachableOverModal,
  ]);
  return null;
}

/** Close host-owned feedback when its action is no longer valid. */
export function useToastDismiss() {
  return toast.dismiss;
}

type NotificationArgs = [
  title: string,
  tone: "success" | "error" | "info",
  action?: {
    label: string;
    onClick(): void;
    timeout?: number;
    /** Let people reach the action when the source is a modal. */
    reachableOverModal?: boolean;
    /** Runs when the toast closes without its action. */
    onDismiss?: (() => void) | undefined;
  },
  /** Milliseconds shown; Infinity holds it until dismissed. */
  duration?: number,
];

/** Completed actions outlive their originating row. */
export function useToastNotification() {
  const toasterId = useContext(ToastHost);
  return (...args: NotificationArgs) => notification(toasterId, ...args);
}

/** The same notification from outside React, in the newest mounted host.
 * Returns its id, or `undefined` when no host is mounted. */
export function showHostToast(...args: NotificationArgs) {
  const toasterId = hosts.at(-1);
  return toasterId === undefined ? undefined : notification(toasterId, ...args);
}

/** Closes a toast that `showHostToast` returned, if it still shows. */
export function dismissHostToast(id: string) {
  toast.dismiss(id);
}

function notification(
  toasterId: string,
  ...[title, tone, action, duration]: NotificationArgs
) {
  // The card stays focusable while Sonner animates it out; act once.
  let acted = false;
  return String(
    toast.custom(
      (id) => (
        <ToastCard
          title={title}
          tone={tone}
          reachableOverModal={action?.reachableOverModal}
          onClose={() => {
            toast.dismiss(id);
          }}
        >
          {action && (
            <Button
              size="compact"
              onClick={() => {
                if (acted) return;
                acted = true;
                toast.dismiss(id);
                action.onClick();
              }}
            >
              {action.label}
            </Button>
          )}
        </ToastCard>
      ),
      {
        id: crypto.randomUUID(),
        toasterId,
        duration: duration ?? (action ? (action.timeout ?? 8000) : 4000),
        ...(action?.onDismiss
          ? {
              onDismiss: () => {
                if (!acted) action.onDismiss?.();
              },
            }
          : {}),
      },
    ),
  );
}

type ComposerToastTone = "success" | "error" | "info";
/** An action a composer toast offers. Once it works, the toast's words say
 * so and the button goes. */
export type ComposerToastAction = {
  label: string;
  /** The toast's words once the action works, such as "Removed Ivy from
   * #design". */
  done: string;
  /** May return a promise; the button shows it's working until it settles. */
  onClick(): unknown;
  /** The toast's words if the action fails. */
  failed(error: unknown): string;
  timeout?: number;
};
export type ComposerToastNotify = (
  title: string,
  tone: ComposerToastTone,
  action?: ComposerToastAction,
) => void;

const COMPOSER_QUIET_MS = 4000;
const COMPOSER_ACTION_MS = 8000;
// How long a toast stays to show its action worked.
const COMPOSER_DONE_MS = 3000;
// Past Sonner's exit, which unmounts a dismissed toast after 200ms.
const COMPOSER_TOASTER_LINGER_MS = 1000;

/**
 * Toasts about what an action in a composer just did, on its top edge.
 * Always mount `status` so screen readers hear the first update. Only when
 * `element` is present, mount it in a zero-height, positioned line before
 * the composer, so the composer covers the tucked part. A toast rises from
 * behind the edge and slides back down; hover or focus holds it, and its X or
 * Escape sends it away. Focus inside it goes back where it came from. The edge
 * holds one toast: a newer one replaces it.
 *
 * When an action works, the toast's words say so, its button goes, and the
 * toast stays a moment to show it. A failure replaces the toast's words. A
 * failure the composer can't show, because its toast has gone or the composer
 * isn't `presented` or mounted, comes as an app toast instead; a success it
 * can't show is dropped.
 */
export function useComposerToast({ presented }: { presented: boolean }) {
  const toasterId = useId();
  const notify = useToastNotification();
  const app = useRef(notify);
  app.current = notify;
  const shown = useRef(presented);
  shown.current = presented;
  // The toast on the edge, which can step aside for a newer one.
  const current = useRef<{ id: string; leave(): void } | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [spoken, setSpoken] = useState<Spoken>();
  const edge = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<HTMLElement | undefined>(undefined);
  const alive = useRef(false);
  const hosted = useRef(false);
  const retirement = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const cancelRetirement = useCallback(() => {
    clearTimeout(retirement.current);
    retirement.current = undefined;
  }, []);
  // Toasts published before their toaster subscribes would be lost.
  const waiting = useRef<(() => void)[]>([]);
  // An effect that runs again at once, as under StrictMode, hasn't left.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancelRetirement();
      queueMicrotask(() => {
        if (!alive.current) current.current?.leave();
      });
    };
  }, [cancelRetirement]);
  const host = useCallback(() => {
    hosted.current = true;
    for (const publish of waiting.current.splice(0)) publish();
    return () => {
      hosted.current = false;
      queueMicrotask(() => {
        if (!hosted.current) current.current?.leave();
      });
    };
  }, []);
  const hostThen = useCallback((publish: () => void) => {
    if (hosted.current) return publish();
    waiting.current.push(publish);
    setOpen(true);
  }, []);
  // Once the last toast has finished leaving, the toaster goes too.
  const retire = useCallback(() => {
    cancelRetirement();
    if (!alive.current) return;
    retirement.current = setTimeout(() => {
      retirement.current = undefined;
      if (!current.current && !waiting.current.length) setOpen(false);
    }, COMPOSER_TOASTER_LINGER_MS);
  }, [cancelRetirement]);
  const show = useCallback<ComposerToastNotify>(
    function show(
      title: string,
      tone: ComposerToastTone,
      action?: ComposerToastAction,
    ) {
      if (!alive.current || !shown.current) {
        if (tone === "error") app.current(title, "error");
        return;
      }
      current.current?.leave();
      cancelRetirement();
      const id = crypto.randomUUID();
      // Once it starts to leave, a result can no longer change this toast.
      let closed = false;
      let result: "none" | "pending" | "done" = "none";
      let content = { title, tone, action };
      const close = () => {
        if (closed) return;
        closed = true;
        if (current.current?.id === id) current.current = undefined;
        setSpoken(undefined);
        // Sonner's item is itself a Tab stop. Making it inert while it
        // still holds focus would send focus to the page.
        const item = edge.current?.querySelector(
          "[data-sonner-toast]:not([inert])",
        );
        if (edge.current?.contains(document.activeElement))
          cameFrom.current?.focus({ preventScroll: true });
        item?.setAttribute("inert", "");
        cameFrom.current = undefined;
        retire();
      };
      const speak = () =>
        setSpoken({
          id: crypto.randomUUID(),
          text: content.action
            ? `${content.title} ${content.action.label}`
            : content.title,
        });
      const dismiss = () => {
        close();
        toast.dismiss(id);
      };
      current.current = {
        id,
        leave() {
          if (closed) return;
          close();
          toast.dismiss(id);
          // A failure is never dropped.
          if (content.tone === "error") app.current(content.title, "error");
        },
      };
      const act = (offered: ComposerToastAction, button: HTMLElement) => {
        if (closed || result !== "none") return;
        result = "pending";
        render(Infinity);
        Promise.resolve()
          .then(() => offered.onClick())
          .then(
            () => {
              if (closed) return;
              result = "done";
              content = {
                title: offered.done,
                tone: "success",
                action: undefined,
              };
              render(Infinity, button.contains(document.activeElement));
              speak();
              // It leaves on time even under the pointer or focus that just
              // pressed it: the result is shown and announced.
              setTimeout(() => {
                if (!closed) {
                  close();
                  toast.dismiss(id);
                }
              }, COMPOSER_DONE_MS);
            },
            (error: unknown) => {
              const words = offered.failed(error);
              if (closed || !shown.current) {
                if (!closed) {
                  close();
                  toast.dismiss(id);
                }
                app.current(words, "error");
                return;
              }
              result = "none";
              const focused = button.contains(document.activeElement);
              content = { title: words, tone: "error", action: undefined };
              render(COMPOSER_QUIET_MS, focused);
              speak();
            },
          );
      };
      // Updating a toast restarts its timer.
      // A button that goes while it holds focus hands focus to the X.
      function render(duration: number, focusClose = false) {
        const offered = content.action;
        toast.custom(
          () => (
            <ToastCard
              variant="composer"
              title={content.title}
              tone={content.tone}
              onClose={dismiss}
              focusClose={focusClose}
            >
              {offered ? (
                <Button
                  size="xs"
                  variant="ghost"
                  loading={result === "pending"}
                  onClick={(event) => act(offered, event.currentTarget)}
                >
                  {offered.label}
                </Button>
              ) : null}
            </ToastCard>
          ),
          {
            id,
            toasterId,
            duration,
            // Not swiped: dragging a toast this small selected text instead.
            dismissible: false,
            onDismiss: close,
            onAutoClose: close,
          },
        );
      }
      hostThen(() => {
        if (closed) return;
        render(
          action ? (action.timeout ?? COMPOSER_ACTION_MS) : COMPOSER_QUIET_MS,
        );
        speak();
      });
    },
    [toasterId, hostThen, retire, cancelRetirement],
  );
  const status = (
    <div className="sr-only" role="status" aria-atomic="true">
      {spoken && <span key={spoken.id}>{spoken.text}</span>}
    </div>
  );
  const element = open ? (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only notes where focus came from, which Sonner forgets when focus lands on a toast that can't be swiped.
    <div
      ref={edge}
      onFocus={({ currentTarget, relatedTarget }) => {
        if (
          relatedTarget instanceof HTMLElement &&
          !currentTarget.contains(relatedTarget)
        )
          cameFrom.current = relatedTarget;
      }}
    >
      <ComposerToaster id={toasterId} host={host} />
    </div>
  ) : null;
  return { show, status, element };
}

/** What the composer's status says; a new id says the same words again. */
type Spoken = { id: string; text: string };

/** The composer's status speaks for its toasts, so Sonner's region doesn't. */
const unspoken = (region: HTMLElement | null) =>
  region?.setAttribute("aria-live", "off");

function ComposerToaster({ id, host }: { id: string; host(): () => void }) {
  useEffect(host, [host]);
  return (
    <Toaster
      ref={unspoken}
      id={id}
      position="bottom-center"
      offset={0}
      mobileOffset={0}
      hotkey={[]}
      customAriaLabel="Message box updates"
      className="buzz-composer-toaster"
    />
  );
}
