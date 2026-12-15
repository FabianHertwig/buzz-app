import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { launchVisible, subscribeLaunch } from "../../app/launch";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import {
  legacyImportPending,
  subscribeLegacyImport,
} from "../communities/legacy-communities";
import type {
  FederatedIdentity,
  SessionSnapshot,
} from "../federated-identity/service";
import { federatedBuilderlabAccount } from "./builderlab-account";
import { PrivateKey } from "./PrivateKey";
import type { Identity } from "./service";
import {
  KEEP_IDENTITY,
  SWITCH_IDENTITY,
  SwitchConsequences,
} from "./SwitchIdentity";

type Session = Pick<FederatedIdentity, "snapshot" | "subscribe" | "request">;

const noSession = () => () => {};

/**
 * What a Keep this computer’s identity or OK was given for: `linked:viewer:restorable`, so the
 * no-backup OK asks again, with Switch, once the account's key is backed up.
 */
const DISMISSED = "buzz.linked-key-dismissed.v1";
const asked = (linked: string, viewer: string, restorable: boolean) =>
  `${linked}:${viewer}:${restorable}`;
function dismissedPair() {
  try {
    return localStorage.getItem(DISMISSED);
  } catch {
    return null;
  }
}
function rememberDismissed(value: string) {
  try {
    localStorage.setItem(DISMISSED, value);
  } catch {
    // Storage refused: it stays quiet for this run only.
  }
}
const noSnapshot = (): SessionSnapshot | undefined => undefined;

/** The build's Builderlab session, or `undefined` for a build without one. */
export const useSession = (
  federated: Pick<FederatedIdentity, "snapshot" | "subscribe"> | undefined,
) =>
  useSyncExternalStore(
    federated?.subscribe ?? noSession,
    federated?.snapshot ?? noSnapshot,
  );

/**
 * Checks, with the app already open, that the Builderlab account signed in
 * here is linked to this device's key. Launch never waits on it: once the
 * saved session is signed in, it reads the account's linked key, the read
 * Settings makes, and asks only when that is another key. No linked key, a
 * refused or absent session, or a failed read (of the linked key or the
 * account's backups) leaves the app as it is.
 *
 * Switch is offered only when Builderlab holds a backup of the account's key,
 * so the Welcome back it restarts into can restore it: it is setup's own
 * replace step, which removes this key and restarts. Otherwise it only says
 * where the account's key is. Keep (or OK) is remembered for this pair of
 * keys and whether Switch was offered, so it asks again only when either key
 * changes or the account's key gets a backup. While it asks, `children` (the
 * backup prompt) stays mounted, keeping what it was told, and is told to wait.
 */
export function LinkedKeyCheck({
  federated,
  identity,
  viewer,
  onReplace,
  children,
}: {
  /** The build's Builderlab session; without one there is nothing to check. */
  federated?: Session | undefined;
  identity: Identity;
  /** The key on this device. */
  viewer: string;
  /** Switch to my account’s identity, for the account linked to `linked`. */
  onReplace: (linked: string) => void;
  /** Rendered throughout, told whether this check is asking. */
  children?: (asking: boolean) => ReactNode;
}) {
  const session = useSession(federated);
  const revision =
    session?.status === "signed-in" && session.authority
      ? session.revision
      : undefined;
  const launching = useSyncExternalStore(subscribeLaunch, launchVisible);
  const importing = useSyncExternalStore(
    subscribeLegacyImport,
    legacyImportPending,
  );
  // The mismatch found, for the session and key it was read with.
  const [found, setFound] = useState<{
    revision: string;
    viewer: string;
    linked: string;
    /** Builderlab holds a backup of the account's key: Welcome back restores it. */
    restorable: boolean;
    /** This device confirmed a backup of its own key. */
    backedUp: boolean;
  }>();
  // Keep's pair, should storage refuse it.
  const dismissed = useRef<string | null>(null);
  // The safe choice, which the restorable question starts on.
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!federated || !revision) return;
    let current = true;
    // A build that can't make the account (no Builderlab URL) has nothing to check.
    Promise.resolve()
      .then(async () => {
        const account = federatedBuilderlabAccount(
          { revision },
          federated,
          identity,
        );
        const linked = await account.linkedKey();
        if (!current || !linked || linked === viewer) return;
        const [backups, backedUp] = await Promise.all([
          account.backupStatus().catch(() => "failed" as const),
          identity.backedUp(viewer).catch(() => false),
        ]);
        // Without an answer it can't say whether Switch would restore it.
        if (backups === "failed") return;
        const restorable =
          backups !== "unavailable" && backups.includes(linked);
        const question = asked(linked, viewer, restorable);
        if (dismissed.current === question || dismissedPair() === question)
          return;
        if (current)
          setFound({ revision, viewer, linked, restorable, backedUp });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [federated, identity, viewer, revision]);
  const asking =
    !!found &&
    found.revision === revision &&
    found.viewer === viewer &&
    !launching &&
    !importing;
  if (!asking) return children?.(false);
  const dismiss = () => {
    const question = asked(found.linked, found.viewer, found.restorable);
    dismissed.current = question;
    rememberDismissed(question);
    setFound(undefined);
  };
  const account = session?.email ?? "Your Builderlab account";
  const prompt = found.restorable ? (
    <AlertDialog
      title="Your account has a different Buzz identity"
      description={`${account} uses a different Buzz identity than the one on this computer. Choose which one to use here.`}
      onClose={dismiss}
      initialFocus={keep}
      actions={
        <>
          <Button ref={keep} onClick={dismiss}>
            {KEEP_IDENTITY}
          </Button>
          <Button variant="destructive" onClick={() => onReplace(found.linked)}>
            {SWITCH_IDENTITY}
          </Button>
        </>
      }
    >
      <SwitchConsequences backedUp={found.backedUp}>
        <PrivateKey identity={identity} />
      </SwitchConsequences>
    </AlertDialog>
  ) : (
    <AlertDialog
      title="Your account’s identity is on another device"
      description={`${account} uses a Buzz identity that isn’t on this computer and isn’t backed up, so Buzz keeps using this computer’s identity.`}
      onClose={dismiss}
      actions={<Button onClick={dismiss}>OK</Button>}
    >
      <p className="m-0 text-body text-subtle">
        To use it here, open Buzz on the device that has it and back up its key
        in Settings → Identity. Buzz then offers to switch.
      </p>
    </AlertDialog>
  );
  return (
    <>
      {children?.(true)}
      {prompt}
    </>
  );
}
